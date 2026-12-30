// The assembly of the annotation digest (spec F11-F15, F18): it measures, transcribes and writes,
// and hands the result to `renderDigest` for the markdown. Nothing here decides what the digest
// *looks* like, and nothing in `digest-builder.ts` touches a file or an OCR backend.
//
// Every dependency that reaches outside this process -- pdf.js, the OCR backend, the vault -- is
// injected, so the whole pipeline runs in a unit test without Obsidian.
//
// Determinism is a hard requirement (F16): the digest is regenerated inside the managed fence on
// every sync and must come out byte-identical for identical input. So no clock, no randomness, and
// the clusters are transcribed one after another rather than in parallel.

import { chapterName } from "./chapter-names";
import { resolveAnchor, type DigestAnchor } from "./digest-anchoring";
import { digestId, digestKey, renderDigest, type AddedPage, type DigestHighlight, type DigestNote, type DigestPage, type NoteRegion } from "./digest-builder";
import type { EpubBook } from "./epub-text";
import { findInkMarks, findMarkerMarks, type InkMark, readsAsMark } from "./ink-marks";
import { clusterStrokes, type StrokeCluster, type TextColumn } from "./margin-notes";
import type { OcrStatus } from "./note-builder";
import type { OcrBackend, OcrFraming, OcrResult } from "./ocr-backend";
import {
	annotatedPageFit,
	isHighlighterOrShader,
	notebookPageFrame,
	recordedColor,
	pageFrame,
	resolveDeviceCanvas,
	sceneRectToPdf,
	type DeviceCanvas,
	type PageFit,
	type PdfRect,
} from "./pdf-renderer";
import { hasTypedText, sceneHeadings, sceneTextPage } from "./scene-text";
import { layoutText } from "./text-layout";
import { bodyLineSpacing, FALLBACK_LINE_HEIGHT_PT, loadPdfText, paragraphBounds, quoteForRects, readingIndex, type PdfHeading, type PdfPageText, type PdfTextDocument } from "./pdf-text";
import { pushUnique } from "./push-unique";
import { correctQuote } from "./quote-correction";
import type { RmHighlight, RmPage, RmRect, RmStroke } from "./rm-parser";

export interface DigestPipelineDeps {
	ocrBackend: OcrBackend;
	/**
	 * F20. False drops margin notes whole -- no callout, no transcription -- and stops the work rather
	 * than the rendering: the clusters are never formed, so no OCR process starts. Deliberately not
	 * optional: a default here would decide a shipped product question in a place nobody looks.
	 */
	marginNotes: boolean;
	/** Injected so tests can drive it without Obsidian; defaults to `loadPdfText`. */
	loadText?: (bytes: Uint8Array) => Promise<PdfTextDocument | null>;
	/**
	 * Called once per page of the digest, for the progress bar. It exists here rather than being
	 * handed to `recognize` because this pipeline transcribes *per cluster* -- finer than a page --
	 * and the bar counts pages: the ticks are aggregated by being emitted from the page loop instead.
	 */
	onPage?: () => void;
}

export interface DigestPageInput {
	pageId: string;
	/** 0-based source-PDF page index. */
	sourceIndex: number;
	/** `#page=` anchor into the embed. */
	embedPage: number;
	scene: RmPage | null;
	/**
	 * True for a page the user added on the device behind the PDF's own pages -- its `cPages` entry
	 * carries no `redir`, so it maps to no source page at all (F21).
	 *
	 * Carried here as a fact rather than inferred from `sourceIndex >= document.pageCount`, which looks
	 * equivalent and is not: a PDF that fails to open reports a page count of 0, and every page of the
	 * document would then read as added on the device.
	 */
	appended?: boolean;
	/**
	 * True for a page to write on (`formPrints`), whose handwriting is the note's transcript. The digest
	 * takes the marks on its print and leaves the handwriting; `DigestBuild.transcribed` says where it is.
	 */
	transcribed?: true;
	/**
	 * Where an appended page sits among the document's own pages, by source page index -- worked out
	 * from the whole page order, which a page-scoped unit is not given. The digest turns the index into
	 * the label the note shows for that page (`DigestPage.added`).
	 */
	place?: { relation: "after" | "before"; sourceIndex: number; nth: number | null };
}

export interface DigestBuild {
	/** The rendered `## Digest` body, "" when the document has no annotations at all. */
	markdown: string;
	/** Non-fatal problems, surfaced in `SyncResult.skipErrors` -- never silent. */
	warnings: string[];
	/**
	 * What transcribing this document's margin notes came to, worst outcome first. The sync engine
	 * takes its OCR accounting from here instead of running a second pass over the whole scenes: the
	 * clusters have already been through the backend, and the platform notice still needs to know
	 * that Vision could not run.
	 */
	ocr: OcrStatus;
	/**
	 * What the transcription backend said went wrong, each sentence once. Apart from `warnings` because
	 * it travels where a notebook's backend warnings travel: into the end-of-sync notices as well as
	 * the diagnostics, since a dead server or a refusing model is something the user can fix now.
	 */
	ocrWarnings: string[];
	/**
	 * Whether some transcription failed in a way the same settings may get past later -- nothing
	 * answered at the backend's endpoint, or the server failed; see `OcrResult.retryable` -- or the
	 * server refused every one and nothing was read (the function `ocrRetryable`). What lets the sync try a
	 * failed digest again without new settings.
	 */
	ocrRetryable: boolean;
	/**
	 * The same entries the markdown was rendered from, with their places on the source document.
	 *
	 * Handed out because the markdown is a rendering and cannot be read back: write-back needs the
	 * rectangles, the page and the block ids, and re-deriving them from the note would mean parsing
	 * our own output. Nothing here is written to the vault.
	 */
	pages: DigestPage[];
	/**
	 * One page with one note for each page given as `transcribed`: where its handwriting is, still without
	 * the words. Not in the markdown. Zotero and Readwise have no transcript, so they get these with the
	 * words the transcript has. Absent for none.
	 */
	transcribed?: DigestPage[];
	/**
	 * The `embedPage` of every page that produced an entry -- what the digest actually carries.
	 *
	 * The caller hands in pages and gets back markdown, which is not enough to answer "is page 4 in
	 * the note?". Since #115 it has to be: a notebook's typed pages are named in its transcript
	 * unless the digest already shows them, and a page the digest kept would then be pointed at twice.
	 */
	covered: number[];
	/**
	 * The pen strokes that are handwriting and reached the note nowhere, because *Your notes on PDFs*
	 * is off: what is left after mark matching and does not have a mark's shape, and every stroke on a
	 * page added on the device. Always 0 with the setting on. What the sync tells the sender of a
	 * document (send spec §6.5) -- a stroke shaped like a mark is left out, it has its own warning and
	 * the setting would not make text of it.
	 */
	unreadHandwriting: number;
}

function describeError(error: unknown): string {
	return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

/** Whitespace-collapsed, because a callout body is one line: a raw newline from OCR or from the `.rm` text would end it. */
function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function unionRect(rects: PdfRect[]): PdfRect | null {
	if (rects.length === 0) return null;
	const x = Math.min(...rects.map((rect) => rect.x));
	const y = Math.min(...rects.map((rect) => rect.y));
	const right = Math.max(...rects.map((rect) => rect.x + rect.width));
	const top = Math.max(...rects.map((rect) => rect.y + rect.height));
	return { x, y, width: right - x, height: top - y };
}

function clusterRect(cluster: StrokeCluster, frame: DeviceCanvas): PdfRect {
	const { minX, minY, maxX, maxY } = cluster.bounds;
	return sceneRectToPdf({ x: minX, y: minY, width: maxX - minX, height: maxY - minY }, frame);
}

/**
 * How far the printed text reaches across the page, in the scene's own frame.
 *
 * The outermost text there is, not the body column: a page number or a running head sits further out
 * than the paragraphs, and taking the paragraphs alone would call the strip they stand in a margin.
 * Null for a page whose text layer holds nothing -- there is no column to speak of, and the clustering
 * falls back to leaving every line its own note.
 */
function textColumn(pageText: PdfPageText, frame: DeviceCanvas): TextColumn | null {
	let left = Infinity;
	let right = -Infinity;
	for (const line of pageText.lines) {
		if (line.text.trim() === "") continue;
		left = Math.min(left, line.x);
		right = Math.max(right, line.x + line.width);
	}
	if (left > right) return null;
	const toScene = (pt: number) => pt / frame.pxToPt - frame.widthPx / 2;
	return { left: toScene(left), right: toScene(right) };
}

/** A one-layer scene holding a single cluster's strokes: the unit the OCR backend is handed. */
function clusterScene(strokes: RmStroke[], formatVersion: number): RmPage {
	return { formatVersion, layers: [{ id: strokes[0].layerId, name: null, strokes }] };
}

/** What one page needs to place its annotations: the transform, its text, and the tolerance unit derived from it. */
interface PageGeometry {
	frame: DeviceCanvas;
	pageText: PdfPageText | null;
	/**
	 * Where the renderer put this page's content on the sheet it wrote out (`annotatedPageFit`): the
	 * identity for a page whose ink stays on the paper, and a shrink for one whose ink runs off it.
	 * Null wherever the frame is a guess, which is the same condition that costs a note its region.
	 */
	fit: PageFit | null;
	/** How far the printed text reaches across this page, in scene px, so the clustering can tell a margin from the text. Null without a text layer. */
	column: TextColumn | null;
	/** This page's own headings, for the anchor cascade -- a note can only be anchored to a heading it sits level with. */
	headings: { title: string; y: number }[];
	/** Every heading in the document, in document order, for the section lookup. */
	documentHeadings: OrderedHeading[];
	/** The `embedPage` of every source page index, so a section heading can link to the page its section starts on. */
	embedPageOfSource: ReadonlyMap<number, number>;
	lineHeightPt: number;
}

/**
 * A highlight and where it sits. Two frames are in play and they are inverted with respect to each
 * other: `pdfRect` is bottom-left origin for the anchor cascade, while `DigestHighlight.top` is a
 * scene coordinate with y growing *down*, which is what `renderDigest` sorts ascending for reading
 * order. Mixing them up prints every page upside down.
 */
interface PlacedHighlight {
	highlight: DigestHighlight;
	pdfRect: PdfRect | null;
	/** True for a pen mark (F23) rather than a marker highlight the device recorded. See `mergeBySentence`. */
	fromInk?: boolean;
}

/** A margin note plus the anchor that decides whether it stands on its own or nests inside a quote. */
interface PlacedNote {
	note: DigestNote;
	anchor: DigestAnchor;
	/** Top-left corner in PDF points, for the section lookup -- the left edge says which column it is in. */
	pdfLeft: number;
	pdfTop: number;
}

/** Everything the per-document work shares; `warnings` is collected across all pages. */
interface BuildState {
	deps: DigestPipelineDeps;
	warnings: string[];
	/** One entry per transcribed cluster, collapsed into `DigestBuild.ocr` at the end. */
	ocrStatuses: OcrStatus[];
	ocrWarnings: string[];
	/**
	 * Whether a transcription came back `retryable`, and how many failed at a refusal (`OcrResult.refused`),
	 * for `DigestBuild.ocrRetryable`. Boxed, because each page's context is a spread of this state: the
	 * arrays are shared, a bare boolean or count would be copied and lost.
	 */
	ocrRetry: { retryable: boolean; refused: number };
	/** `DigestBuild.unreadHandwriting`, boxed for the same reason. */
	unread: { strokes: number };
}

/**
 * The document's OCR outcome, worst first: a backend that could not run here outranks one that
 * failed, which outranks a success, which outranks a document that had nothing to transcribe.
 * Ordered this way because the counters it feeds drive a *notice* -- the user needs to hear the
 * worst thing that happened, not the commonest.
 */
export function worstOcrStatus(statuses: OcrStatus[]): OcrStatus {
	for (const status of ["unavailable", "failed", "ok"] as const) {
		if (statuses.includes(status)) return status;
	}
	return "skipped";
}

interface PageContext extends BuildState {
	page: DigestPageInput;
	geometry: PageGeometry;
	highlights: PlacedHighlight[];
}

/** The lowest of a highlight's rectangles (scene y grows down), for the junction test below. */
function bottomRect(highlight: RmHighlight): RmRect {
	return highlight.rects.reduce((lowest, rect) => (rect.y > lowest.y ? rect : lowest));
}

/** The highest of a highlight's rectangles. */
function topRect(highlight: RmHighlight): RmRect {
	return highlight.rects.reduce((highest, rect) => (rect.y < highest.y ? rect : highest));
}

/** `markedRange`'s threshold, restated: how much of a line's height a rectangle must cover to sit on it. */
const WRAP_LINE_OVERLAP = 0.3;

/** The reading-order index of the text line a rectangle sits on, or null when it covers none. */
function lineIndexAt(page: PdfPageText, rect: PdfRect): number | null {
	let best: number | null = null;
	let bestOverlap = 0;
	page.lines.forEach((line, index) => {
		const overlap = Math.min(rect.y + rect.height, line.y + line.height) - Math.max(rect.y, line.y);
		if (overlap <= (line.height > 0 ? WRAP_LINE_OVERLAP * line.height : 0)) return;
		if (rect.x >= line.x + line.width || rect.x + rect.width <= line.x) return;
		if (overlap > bestOverlap) {
			bestOverlap = overlap;
			best = index;
		}
	});
	return best;
}

/**
 * Whether `below` continues the marker gesture that ends in `above`: same colour, sitting on the
 * very next text line, and the wrap shape at the junction -- the upper run reaches the end of its
 * line, the lower one starts at the beginning of its own. Two runs that are stacked but stop short
 * of their line ends are two separate swipes, not one wrapped gesture.
 */
function isWrappedContinuation(above: RmHighlight, below: RmHighlight, frame: DeviceCanvas, page: PdfPageText): boolean {
	if (above.color !== below.color) return false;
	if (above.rects.length === 0 || below.rects.length === 0) return false;
	const upper = sceneRectToPdf(bottomRect(above), frame);
	const lower = sceneRectToPdf(topRect(below), frame);
	const upperIndex = lineIndexAt(page, upper);
	const lowerIndex = lineIndexAt(page, lower);
	if (upperIndex === null || lowerIndex === null || lowerIndex !== upperIndex + 1) return false;
	const upperLine = page.lines[upperIndex];
	const lowerLine = page.lines[lowerIndex];
	// About two characters of slack: the device's line-snapped rectangles land well within that.
	const slack = 2 * Math.max(upperLine.height, lowerLine.height);
	return upper.x + upper.width >= upperLine.x + upperLine.width - slack && lower.x <= lowerLine.x + slack;
}

/**
 * Rejoins the marker gestures the device split one per line.
 *
 * A highlight drawn across a paragraph arrives as one run per wrapped line, each with its own id and
 * text snippet. The reader drew one highlight, so the digest owes them one entry -- per-sentence
 * merging alone (see `mergeBySentence`) prints a multi-sentence gesture as one entry per sentence it
 * crossed. The merged run keeps the topmost id, so the entry's F15 block id is the one that entry
 * carried while the runs were still separate. Without a text layer the runs stay separate: the wrap
 * shape can only be read against the lines the text actually occupies.
 */
function mergeMarkerStrokes(sources: RmHighlight[], frame: DeviceCanvas, page: PdfPageText | null): RmHighlight[] {
	if (page === null) return sources;
	const topOf = (highlight: RmHighlight) => (highlight.rects.length > 0 ? topRect(highlight).y : Number.POSITIVE_INFINITY);
	const sorted = [...sources].sort((a, b) => topOf(a) - topOf(b) || a.id.localeCompare(b.id));
	const groups: RmHighlight[][] = [];
	for (const source of sorted) {
		const group = groups[groups.length - 1];
		if (group && source.rects.length > 0 && isWrappedContinuation(group[group.length - 1], source, frame, page)) group.push(source);
		else groups.push([source]);
	}
	return groups.map((members) =>
		members.length === 1
			? members[0]
			: {
					...members[0],
					text: members.map((member) => member.text).filter((text) => text !== "").join(" "),
					rects: members.flatMap((member) => member.rects),
				},
	);
}

function buildHighlights(page: DigestPageInput, geometry: PageGeometry): PlacedHighlight[] {
	const { frame, pageText } = geometry;
	return mergeMarkerStrokes(page.scene?.highlights ?? [], frame, pageText).map((source) => {
		const rects = source.rects.map((rect) => sceneRectToPdf(rect, frame));
		const found = pageText ? quoteForRects(pageText, rects, source.text) : null;
		return {
			pdfRect: unionRect(rects),
			highlight: {
				id: digestId("hl", page.pageId, source.id),
				key: digestKey(page.pageId, source.id),
				// Only where they name a place on the source page. Without a text layer the frame is the
				// device screen (see `buildDigest`), and the same numbers would put the mark somewhere on
				// the tablet -- the condition `DigestPage.source` is derived from.
				rects: pageText === null ? [] : rects,
				tool: "marker",
				// F4's soft fail: without a text layer -- or when the rectangles hit no line -- the
				// device's own recorded text is still the truth about what was highlighted.
				sentence: found?.sentence ?? oneLine(source.text),
				marked: found?.marked ?? [],
				color: recordedColor(source),
				notes: [],
				section: null,
				top: source.rects.length === 0 ? 0 : Math.min(...source.rects.map((rect) => rect.y)),
			},
		};
	});
}

/**
 * The pen marks on this page as highlights (F23), and the handwriting that is left to cluster.
 *
 * A mark renders exactly as a marker highlight does -- same `==...==`, no distinction. The reader
 * wants the passage, not the tool it was marked with, and the alternative is a second markup nobody
 * asked to learn.
 *
 * **Not gated by F20.** That setting governs transcribing the reader's handwriting, and this is not
 * that: the text of a mark entry comes out of the PDF, exactly as a marker highlight's does. It also
 * makes underlines work where no OCR backend exists at all.
 */
function placeMark(page: DigestPageInput, mark: InkMark, tool: "marker" | "pen"): PlacedHighlight {
	return {
		pdfRect: mark.pdfRect,
		fromInk: true,
		highlight: {
			tool,
			id: digestId("hl", page.pageId, mark.strokeId),
			key: digestKey(page.pageId, mark.strokeId),
			// One box, and it is the marked *text's* rather than the ink's -- see `InkMark.pdfRect`. An
			// underline's own box sits in the whitespace below the words, which is not what was marked.
			rects: [mark.pdfRect],
			sentence: mark.sentence,
			marked: mark.marked,
			// A pen has no marker colour, and F9 would not render one anyway; a marker swipe has its own.
			color: mark.color ?? null,
			notes: [],
			section: null,
			top: mark.top,
		},
	};
}

function buildInkMarks(page: DigestPageInput, geometry: PageGeometry, ink: RmStroke[]): { marks: PlacedHighlight[]; strokes: RmStroke[] } {
	if (geometry.pageText === null) return { marks: [], strokes: ink };
	const found = findInkMarks(ink, geometry.pageText, geometry.frame, geometry.lineHeightPt);
	// A pen, whatever shape it drew: a line under the words, a ring around them. `fromInk` above says
	// "found among the strokes", which a marker swipe is too -- this says which hand made it.
	return { strokes: found.strokes, marks: found.marks.map((mark) => placeMark(page, mark, "pen")) };
}

/**
 * The passages the reader swiped the marker across, as highlights.
 *
 * Not part of {@link buildInkMarks}: a marker stroke is never handwriting, so there is nothing to
 * hand back and nothing to cluster. It is told apart by the tool it was drawn with, not by its shape.
 */
function buildMarkerMarks(page: DigestPageInput, geometry: PageGeometry): PlacedHighlight[] {
	if (geometry.pageText === null) return [];
	const marker = (page.scene?.layers ?? []).flatMap((layer) => layer.strokes).filter((stroke) => isHighlighterOrShader(stroke.penType));
	return findMarkerMarks(marker, geometry.pageText, geometry.frame, geometry.lineHeightPt).map((mark) => placeMark(page, mark, "marker"));
}

/**
 * True when both highlights cover the same passage. Containment, not equality: a highlight whose
 * rectangles hit fewer text lines gets a shorter context to expand its sentence in, so the same
 * passage comes back truncated for the smaller runs. On page 6 of the fixture document three of the
 * four runs stop at "... mit einem Prompt wie dem" while the largest reaches the sentence's end --
 * equality would still print that sentence twice.
 */
function coversSameSentence(a: string, b: string): boolean {
	return a !== "" && b !== "" && (a.includes(b) || b.includes(a));
}

/**
 * Merges the highlights of one page that cover the same sentence into one entry carrying all of
 * their runs.
 *
 * The device stores every version of a selection the user adjusted, so one passage arrives as
 * several overlapping `glyph_def` runs -- pages 6 and 7 of the fixture document each print the same
 * sentence four times without this. The survivor is the topmost contributing highlight: its id and
 * its position, so reading order and the F15 id stability of the entry that stays are untouched.
 * `survivorOf` maps every merged-away id to it, so a note anchored to one does not dangle.
 */
function mergeBySentence(placed: PlacedHighlight[]): { highlights: PlacedHighlight[]; survivorOf: Map<string, string> } {
	// Connected components, not first-match. A run can be the one that shows two earlier groups belong
	// together -- on page 8 of the acceptance document the widest of three overlapping selections
	// covers both a group formed before it and one formed after -- and dropping it into whichever it
	// met first left the other printing the same sentence a second time.
	const groups: PlacedHighlight[][] = [];
	for (const item of placed) {
		const matching = groups.filter((members) =>
			members.some((member) => coversSameSentence(member.highlight.sentence, item.highlight.sentence)),
		);
		const [first, ...rest] = matching;
		if (!first) groups.push([item]);
		else {
			first.push(item, ...rest.flat());
			for (const other of rest) groups.splice(groups.indexOf(other), 1);
		}
	}

	const survivorOf = new Map<string, string>();
	const highlights = groups.map((members) => {
		// The topmost contributing highlight survives -- but a marker highlight is preferred over a pen
		// mark (F23) whatever their order, because the entry keeps the survivor's id and the marker's is
		// the older one. A reader who underlines a sentence they had already highlighted would otherwise
		// find every `^hl-` link into it broken on the next sync, which is exactly what F15 promises not
		// to do. Their ink usually sits above the text too, so it would win the position test outright.
		const recorded = members.filter((item) => !item.fromInk);
		const survivor = (recorded.length > 0 ? recorded : members).reduce((best, item) => (item.highlight.top < best.highlight.top ? item : best));
		// The longest sentence is the complete one; the others are its truncated context.
		const longest = members.reduce((best, item) =>
			item.highlight.sentence.length > best.highlight.sentence.length ? item : best,
		);
		for (const member of members) survivorOf.set(member.highlight.id, survivor.highlight.id);
		return {
			...survivor,
			highlight: {
				...survivor.highlight,
				sentence: longest.highlight.sentence,
				marked: members.flatMap((member) => member.highlight.marked),
				// Every member's boxes, not the survivor's alone: the reader drew one selection and
				// adjusted it, and all of it is what they marked. `pdfRect` stays the survivor's -- it is
				// the anchor cascade's input, and that is about where the entry *sits*.
				rects: members.flatMap((member) => member.highlight.rects),
				// A passage that was swiped *and* underlined is a highlight: the marker is the stronger
				// claim, and the survivor may be the pen only because it sits a fraction higher.
				tool: members.some((member) => member.highlight.tool === "marker") ? ("marker" as const) : ("pen" as const),
			},
		};
	});
	return { highlights, survivorOf };
}

function anchorFor(rect: PdfRect, { geometry, highlights }: PageContext): DigestAnchor {
	// Without the page's own size the frame is the device screen, i.e. a guess, and every distance
	// measured in it is a guess too. "On this page" is then the whole truth, and the cascade is not
	// asked a question it cannot answer.
	if (geometry.pageText === null) return { kind: "page" };

	return resolveAnchor(rect, {
		headings: geometry.headings,
		highlights: highlights
			.filter((placed): placed is PlacedHighlight & { pdfRect: PdfRect } => placed.pdfRect !== null)
			.map((placed) => ({ id: placed.highlight.id, rect: placed.pdfRect })),
		lines: geometry.pageText.lines,
		lineHeight: geometry.lineHeightPt,
	});
}

/**
 * Where the reader can be shown this note's handwriting: the embed's page and the ink's box, with y
 * measured from the page top because that is the axis a pdf.js viewport uses. `clusterRect` hands
 * back the PDF's own bottom-left y, which the anchor cascade needs and a viewport does not.
 *
 * Placed by the renderer's own transform rather than read straight off the source page. The two agree
 * for most documents and do not for exactly the notes this feature is for: a page whose ink runs off
 * the paper is drawn shrunk to fit its sheet (`annotatedPageFit`), and a viewport measures what was
 * drawn. Reading the source page's coordinates there would slide every band on such a page sideways.
 *
 * Null without a text layer. The frame is then the *device screen* rather than the page (see
 * `buildDigest`), so the rectangle would not name a place in the PDF at all -- while the embed's own
 * strokes are drawn against the page. Better no button than one that opens the wrong strip of paper;
 * such a document already warns that its text could not be read.
 */
function noteRegion(rect: PdfRect, { page, geometry }: PageContext): NoteRegion | null {
	const { fit } = geometry;
	if (geometry.pageText === null || fit === null) return null;
	const { scale, dx, dy } = fit;
	return {
		page: page.embedPage,
		x: rect.x * scale + dx,
		y: geometry.frame.heightPt - ((rect.y + rect.height) * scale + dy),
		width: rect.width * scale,
		height: rect.height * scale,
	};
}

/**
 * The same rectangle, but only where it names a place on the *source* page.
 *
 * Without a text layer the frame is the device screen (see `buildDigest`), so the numbers describe a
 * spot on the tablet rather than in the PDF -- and something drawing them back onto the document
 * would put the mark anywhere. The one condition is `DigestPage.source`, which is derived from the
 * same fact.
 */
function sourceRect(rect: PdfRect, { geometry }: PageContext): PdfRect | null {
	return geometry.pageText === null ? null : rect;
}

/**
 * One transcription, with what the backend said about it kept.
 *
 * The backends do not throw: a server that is down or a model that refuses comes back as a `failed`
 * result carrying its reason in `warnings`. Only the status used to be kept here, so the entry read
 * "could not be transcribed" and nothing anywhere said why. The reason is now kept -- once per cause,
 * since every note of a document hits the same dead server.
 */
async function transcribe(state: BuildState, scene: RmPage, framing: OcrFraming): Promise<OcrResult> {
	const result = await state.deps.ocrBackend.recognize([scene], undefined, framing);
	state.ocrStatuses.push(result.status);
	pushUnique(state.ocrWarnings, result.warnings ?? []);
	if (result.retryable) state.ocrRetry.retryable = true;
	if (result.refused && result.status === "failed") state.ocrRetry.refused++;
	return result;
}

/**
 * Whether a later sync may try this digest's lost transcriptions again with the same settings: when
 * one failed in a way that passes on its own (`OcrResult.retryable`), and when nothing was read at all
 * and every failure was a refusal (`OcrResult.refused`).
 *
 * A whole PDF refused is almost always fixed outside the plugin -- a model not pulled yet, a credit
 * balance run out -- and with nothing read, a retry pays for no note twice. One refused note among
 * notes that were read is not that: a content policy refuses it again, and every hour the whole PDF
 * would be paid for anew. Nor is a refusal beside a truncation, which the same model repeats.
 */
function ocrRetryable({ ocrStatuses, ocrRetry }: BuildState): boolean {
	if (ocrRetry.retryable) return true;
	const failed = ocrStatuses.filter((status) => status === "failed").length;
	return !ocrStatuses.includes("ok") && failed > 0 && failed === ocrRetry.refused;
}

/** Transcribes one cluster and turns it into a note. Called strictly one cluster at a time -- see `buildNotes`. */
async function buildNote(context: PageContext, cluster: StrokeCluster): Promise<PlacedNote> {
	const { page, geometry, warnings } = context;
	const id = digestId("nt", page.pageId, cluster.anchorStrokeId);
	const scene = clusterScene(cluster.strokes, page.scene?.formatVersion ?? 0);

	let text = "";
	try {
		text = oneLine((await transcribe(context, scene, "note")).text);
	} catch (error) {
		context.ocrStatuses.push("failed");
		warnings.push(`Page ${page.embedPage}: a margin note could not be transcribed (${describeError(error)}). Its entry says so and still shows the handwriting on request.`);
	}

	// No image is written, ever: the vault's PDF already has this ink drawn into it, so the entry
	// carries the place instead of a copy. What a reader gets on request is that place, drawn out of
	// the embed -- and a document with no crops in it is the point of the exercise.
	const rect = clusterRect(cluster, geometry.frame);
	const anchor = anchorFor(rect, context);
	// The clip is for context: handwriting beside a paragraph shows that paragraph, not just the strip
	// of prose level with the ink. The ink stays inside the region, so it is always in the picture.
	const paragraph = geometry.pageText ? paragraphBounds(geometry.pageText, rect.y + rect.height, rect.y) : null;
	const regionRect = paragraph ? (unionRect([rect, paragraph]) ?? rect) : rect;
	return {
		// `rect` is the ink itself; `region` is the wider clip that includes the paragraph beside it,
		// placed in the render. A sticky note in another reader belongs on the handwriting, not on the
		// paragraph it comments on.
		note: { id, key: digestKey(page.pageId, cluster.anchorStrokeId), anchor, text, region: noteRegion(regionRect, context), rect: sourceRect(rect, context), top: cluster.rowTop },
		anchor,
		pdfLeft: rect.x,
		pdfTop: rect.y + rect.height,
	};
}

/**
 * Sequential on purpose. Each `recognize` call spawns its own Vision process, so running the
 * clusters in parallel would multiply the process count by whatever a page happens to contain.
 * Serializing costs one OCR round-trip per margin note and buys a predictable machine load and a
 * deterministic result.
 */
async function buildNotes(context: PageContext, clusters: StrokeCluster[]): Promise<PlacedNote[]> {
	const notes: PlacedNote[] = [];
	for (const cluster of clusters) notes.push(await buildNote(context, cluster));
	return notes;
}

/** A heading placed in document order. A `Fit` destination carries no y and sits at the top of its page, which `Infinity` says. */
interface OrderedHeading {
	pageIndex: number;
	x: number | null;
	y: number;
	title: string;
}

/**
 * Page order, and within a page down the page -- PDF y grows upward, so a larger y comes first.
 *
 * Down-the-page is not reading order on a multi-column page, and `sectionAt` re-decides that part
 * against the page's own lines. What this sort has to get right is the order *across* pages, which
 * is all the rest of the lookup depends on.
 */
function orderHeadings(headings: PdfHeading[]): OrderedHeading[] {
	return headings
		.map((heading) => ({ pageIndex: heading.pageIndex, x: heading.x, y: heading.y ?? Number.POSITIVE_INFINITY, title: heading.title }))
		.sort((a, b) => (a.pageIndex !== b.pageIndex ? a.pageIndex - b.pageIndex : a.y === b.y ? 0 : b.y - a.y));
}

/**
 * How far into a page a point sits, as a number that only has to be comparable with others from the
 * same page. The page's own lines give reading order where there are any; without a text layer
 * there is nothing better than down-the-page, which is what the negated y is.
 */
function pageRank(pageText: PdfPageText | null, x: number | null, y: number): number {
	if (!pageText || pageText.lines.length === 0) return -y;
	// A heading whose destination named no left edge could be in either column; the leftmost one is
	// the better guess, since that is where a section starts.
	return readingIndex(pageText, x ?? Math.min(...pageText.lines.map((line) => line.x)), y);
}

/**
 * The entry's place in the page's reading order, for `pageEntries` in digest-builder.ts to sort by;
 * undefined without a text layer, where `top` is all there is. The same rank `sectionAt` weighs.
 */
function readingOrder(pageText: PdfPageText | null, x: number, y: number): number | undefined {
	return pageText && pageText.lines.length > 0 ? pageRank(pageText, x, y) : undefined;
}

/**
 * The section an entry belongs to: the last heading that comes at or before it *in the document*,
 * not on its page. A page's first annotation usually sits above that page's first heading, and the
 * section it belongs to is then the one still open from an earlier page.
 *
 * Within the entry's own page the comparison runs on reading order rather than on y. On a
 * two-column page the two disagree constantly -- the right column's headings all sit higher than the
 * left column's text while coming after it -- and taking y for the answer mislabelled a third of the
 * acceptance paper, every left-column annotation picking up a heading from the column beside it.
 *
 * Reading order cannot separate an entry from the heading it sits *level with*, though, since the
 * two share a line. That case keeps deciding on y, and deliberately puts the entry in the section
 * above: a note written *at* a heading sits slightly above that heading's baseline, and it has to
 * print before the bold line it belongs under (see `pageEntries` in digest-builder.ts). A
 * heading-anchored note does not come through here at all -- it takes the heading the cascade gave
 * it, for the same reason.
 */
function sectionAt(pageIndex: number, pdfLeft: number, pdfTop: number, headings: OrderedHeading[], pageText: PdfPageText | null): SectionHeading | null {
	const rank = pageRank(pageText, pdfLeft, pdfTop);
	let carried: SectionHeading | null = null;
	let best: SectionHeading | null = null;
	let bestRank = Number.NEGATIVE_INFINITY;

	for (const heading of headings) {
		// Sorted by page, so the first heading on a later page ends the search.
		if (heading.pageIndex > pageIndex) break;
		if (heading.pageIndex < pageIndex) {
			carried = heading;
			continue;
		}
		// Not sorted by reading order, so every heading on this page is weighed rather than the first
		// one past the entry ending it: the nearest one at or before the entry wins.
		const at = pageRank(pageText, heading.x, heading.y);
		if (at > rank || (at === rank && heading.y < pdfTop)) continue;
		if (at >= bestRank) {
			best = heading;
			bestRank = at;
		}
	}

	return best ?? carried;
}

/** What `sectionAt` answers with: the heading's title and the source page it stands on. */
type SectionHeading = Pick<OrderedHeading, "title" | "pageIndex">;

/** The entry's `section` and `sectionPage` for a heading, or no section at all. */
function sectionFields(heading: SectionHeading | null, geometry: PageGeometry): { section: string | null; sectionPage?: number } {
	if (heading === null) return { section: null };
	return { section: heading.title, sectionPage: geometry.embedPageOfSource.get(heading.pageIndex) };
}

/**
 * A page's text line by line, trimmed and without blank lines. Newlines survive here where a margin
 * note collapses them: the page's line structure is most of what a page of notes says, and
 * `renderNote` gives every line its own callout prefix.
 */
function pageLines(text: string): string {
	return text.replace(/\r\n?/g, "\n").split("\n").map((line) => line.trim()).filter((line) => line !== "").join("\n");
}

/**
 * The single entry a page added on the device produces: the whole page transcribed in one pass (F21).
 *
 * None of the margin-note machinery means anything here. There is no source page under the ink, so
 * there is no text to sit beside, no heading to anchor to and no section to belong to -- the cascade
 * would hand all of it the same "on this page" it already has by being printed under the page's own
 * heading. And the page is not annotation of the document, so carrying the last section heading of the
 * PDF onto it would file the reader's own notes under someone else's chapter.
 *
 * **No region.** There is no source page under this ink, so there is no page region to draw it out
 * of. What makes it checkable is the embed, which shows the page whole (`inkCanvas` in
 * `pdf-renderer.ts`).
 */
async function buildPageTranscript(state: BuildState, page: DigestPageInput, ink: RmStroke[]): Promise<{ entry: DigestNote & { section: string | null }; unread: boolean }> {
	// Typed text is exact already, so a page that carries nothing else needs no transcription at all --
	// and it stands in for the page when the handwriting beside it could not be read (issue #247).
	const typed = pageLines(page.scene?.text ? layoutText(page.scene.text).lines.map((line) => line.text).join("\n") : "");
	let text = typed;
	// The handwriting was there and was not read: what the entry says is less than what the page says.
	let unread = false;
	if (ink.length > 0) {
		try {
			// Handed over with its typed text, which every backend places among the ink by height, as on
			// a notebook page (`splitAtTypedText`, Vision's `insertTypedText`).
			const result = await transcribe(state, { ...clusterScene(ink, page.scene?.formatVersion ?? 0), text: page.scene?.text }, "added-page");
			text = pageLines(result.text) || typed;
			unread = result.status === "failed" || result.status === "unavailable";
		} catch (error) {
			state.ocrStatuses.push("failed");
			state.warnings.push(`Page ${page.embedPage}: this page was added on the device and could not be transcribed (${describeError(error)}).`);
			unread = true;
		}
	}
	return {
		entry: {
			// The entry *is* the page, so the page is its identity -- stable across re-syncs without
			// depending on which stroke happens to carry the smallest CRDT id.
			id: digestId("nt", page.pageId, "page"),
			key: digestKey(page.pageId, "page"),
			anchor: { kind: "page" },
			text,
			region: null,
			rect: null,
			top: 0,
			wholePage: true,
			section: null,
		},
		unread,
	};
}

/** Null for a page with neither a highlight nor a margin note: an unannotated page is not part of the digest. */
/**
 * What to call this page in the digest: the source document's own label for it, its ordinal where the
 * document has no labels -- or nothing at all for a page added on the device.
 *
 * That last case is the one worth stating. Such a page has no source page, so `sourceIndex` falls
 * back to the position it sits at, and a page inserted after the book's page 8 would be labelled
 * "Page 9" -- a page of the book that exists, is somewhere else entirely, and often carries a note of
 * its own. Measured on a real device while verifying exactly this (spec §7).
 */
function pageLabelOf(page: DigestPageInput, geometry: PageGeometry): string | null {
	if (page.appended) return null;
	return geometry.pageText?.label ?? String(page.sourceIndex + 1);
}

async function buildPage(state: BuildState, page: DigestPageInput, geometry: PageGeometry, labelOf: (sourceIndex: number) => Promise<string>): Promise<DigestPage | null> {
	const placed = buildHighlights(page, geometry);
	const ink = (page.scene?.layers ?? []).flatMap((layer) => layer.strokes).filter((stroke) => !isHighlighterOrShader(stroke.penType));

	// F21, and gated by F20 exactly as the margin notes are: the setting governs what the reader wrote or
	// typed on a PDF, and leaving it ungated would put the handwriting back in the note as a flat
	// transcript with the setting off -- the leak ticket 12 closed. Typed text goes with it (issue #247).
	if (page.appended) {
		if (!state.deps.marginNotes) state.unread.strokes += ink.length;
		if (!state.deps.marginNotes || (ink.length === 0 && !hasTypedText(page.scene))) return null;
		const { entry, unread } = await buildPageTranscript(state, page, ink);
		// Ahead of page 1 where the caller could not say: a document whose own pages are all gone.
		const place = page.place ?? { relation: "before", sourceIndex: 0, nth: null };
		const added: AddedPage = { relation: place.relation, label: await labelOf(place.sourceIndex), sourceIndex: place.sourceIndex, nth: place.nth, ...(unread ? { unread: true as const } : {}) };
		// A page added on the device is not a page of the source document, so nothing on it can be
		// placed there -- which is why write-back makes it a note of its own (Zotero spec §2).
		return { pageLabel: pageLabelOf(page, geometry), embedPage: page.embedPage, source: null, highlights: [], notes: [entry], added };
	}

	// Before the clustering, so a mark never joins the note beside it: `HORIZONTAL_TOLERANCE` is three
	// line heights, and an underline shares its line with whatever was written in the margin next to it.
	const { marks, strokes: handwriting } = buildInkMarks(page, geometry, ink);
	placed.push(...marks, ...buildMarkerMarks(page, geometry));

	// F18 reaches here too. With F20 off a leftover stroke goes nowhere at all -- no cluster, nothing
	// in the note -- and for handwriting that is the setting working as asked. A stroke shaped
	// like a mark is the exception worth a line: the reader drew it *at* the text and expects to find
	// it quoted, and the reasons it missed (drawn too low, struck through, over a patch the text layer
	// does not cover) are invisible from the note.
	if (!state.deps.marginNotes) {
		const missed = handwriting.filter((stroke) => readsAsMark(stroke, geometry.frame, geometry.lineHeightPt)).length;
		state.unread.strokes += handwriting.length - missed;
		if (missed > 0 && geometry.pageText !== null) {
			state.warnings.push(
				missed === 1
					? `Page ${page.embedPage}: a pen mark could not be matched to any text there, so it is not in the digest. The embedded render still shows it.`
					: `Page ${page.embedPage}: ${missed} pen marks could not be matched to any text there, so they are not in the digest. The embedded render still shows them.`,
			);
		}
	}

	// F20 off stops here, before any cluster exists: no cluster, no OCR call, no callout. So does a page
	// to write on, whose handwriting is transcribed whole.
	const clusters = state.deps.marginNotes && page.transcribed !== true
		? clusterStrokes(handwriting, geometry.lineHeightPt / geometry.frame.pxToPt, geometry.column ?? undefined)
		: [];
	if (placed.length === 0 && clusters.length === 0) return null;

	// Anchored against every highlight there is -- pen marks included -- and merged only afterwards: the cascade
	// measures distances to rectangles, and a run that is about to be merged away is still ink on the
	// page next to which the note was written.
	const notes = await buildNotes({ ...state, page, geometry, highlights: placed }, clusters);
	const { highlights, survivorOf } = mergeBySentence(placed);
	const standalone: (DigestNote & { section: string | null; order?: number })[] = [];
	for (const { note, anchor, pdfLeft, pdfTop } of notes) {
		const hostId = anchor.kind === "highlight" ? survivorOf.get(anchor.highlightId) : undefined;
		const host = hostId === undefined ? undefined : highlights.find((item) => item.highlight.id === hostId);
		if (host) host.highlight.notes.push({ ...note, anchor: { kind: "highlight", highlightId: host.highlight.id } });
		else {
			// A heading-anchored note sits level with its heading, so the section starts on its own page.
			const heading = anchor.kind === "heading" ? { title: anchor.heading, pageIndex: page.sourceIndex } : sectionAt(page.sourceIndex, pdfLeft, pdfTop, geometry.documentHeadings, geometry.pageText);
			standalone.push({ ...note, ...sectionFields(heading, geometry), order: readingOrder(geometry.pageText, pdfLeft, pdfTop) });
		}
	}

	for (const { highlight, pdfRect } of highlights) {
		// A highlight without rectangles has no position at all; the page top is the least wrong place
		// for it, and it keeps the entry in the digest instead of dropping it.
		const top = pdfRect ? pdfRect.y + pdfRect.height : geometry.frame.heightPt;
		const left = pdfRect ? pdfRect.x : 0;
		Object.assign(highlight, sectionFields(sectionAt(page.sourceIndex, left, top, geometry.documentHeadings, geometry.pageText), geometry));
		highlight.order = readingOrder(geometry.pageText, left, top);
	}

	return {
		pageLabel: pageLabelOf(page, geometry),
		embedPage: page.embedPage,
		// The frame is the source page's own only when its text layer could be read; otherwise it is
		// the device screen and nothing measured here belongs to the document.
		source: geometry.pageText === null ? null : { index: page.sourceIndex, widthPt: geometry.frame.widthPt, heightPt: geometry.frame.heightPt },
		highlights: highlights.map((item) => item.highlight),
		notes: standalone,
	};
}

/** The handwriting of a page to write on as one note without its words (`DigestBuild.transcribed`). */
function transcribedPage(page: DigestPageInput, geometry: PageGeometry): DigestPage {
	const { frame, pageText } = geometry;
	// It is a page to write on because there is handwriting on it, so it has a scene.
	const pen = page.scene!.layers.flatMap((layer) => layer.strokes).filter((stroke) => !isHighlighterOrShader(stroke.penType) && stroke.points.length > 0);
	const rects = pen.map(({ points }) => {
		const [xs, ys] = [points.map(({ x }) => x), points.map(({ y }) => y)];
		const [left, top] = [Math.min(...xs), Math.min(...ys)];
		return sceneRectToPdf({ x: left, y: top, width: Math.max(...xs) - left, height: Math.max(...ys) - top }, frame);
	});
	return {
		pageLabel: pageLabelOf(page, geometry),
		embedPage: page.embedPage,
		source: pageText === null ? null : { index: page.sourceIndex, widthPt: frame.widthPt, heightPt: frame.heightPt },
		highlights: [],
		notes: [
			{
				// The page is its identity, as for a page added on the device (`buildPageTranscript`).
				id: digestId("nt", page.pageId, "page"),
				key: digestKey(page.pageId, "page"),
				anchor: { kind: "page" },
				text: "",
				region: null,
				rect: pageText === null ? null : unionRect(rects),
				top: 0,
				section: null,
			},
		],
	};
}

/** Whether this page carries anything the text layer would have served: a highlight to quote in context, or ink to place beside a sentence. */
function isAnnotated(scene: RmPage | null): boolean {
	return (scene?.highlights?.length ?? 0) > 0 || (scene?.layers ?? []).some((layer) => layer.strokes.length > 0);
}

async function readPageText(document: PdfTextDocument | null, page: DigestPageInput, warnings: string[]): Promise<PdfPageText | null> {
	if (!document) return null;
	// A page added on the device has no source page, so `getPage` throws and the reader returns null --
	// which is not a failure and must not be reported as one. Both halves of the message below would be
	// false for it: nothing failed to be read, and such a page carries no highlights to fall back on.
	if (page.appended) return null;
	try {
		const text = await document.page(page.sourceIndex);
		// Only where the page had something to lose. A whole-document unit walks every page, and a book
		// or an article ends in pages that are one picture and nothing else -- measured: the last two
		// pages of an extension-captured article are charts with no text item on them at all. Reporting
		// a degradation on a page the reader never marked trains them to ignore the line on the page
		// where it is true.
		if (text === null && isAnnotated(page.scene)) {
			warnings.push(`Page ${page.embedPage}: the PDF has no readable text there, so highlights quote the text recorded on the device.`);
		}
		return text;
	} catch (error) {
		warnings.push(`Page ${page.embedPage}: the PDF's text could not be read (${describeError(error)}).`);
		return null;
	}
}

/**
 * Where a document's text comes from. Both kinds arrive as the same `PdfPageText` per page, so
 * everything downstream -- quoting, anchoring, the section lookup -- reads one shape and does not
 * know which it was handed.
 *
 * `typed-text` is a page the reader did not write by hand but typed, or had typed for them: an
 * article the "Read on reMarkable" extension sent to the device as a notebook, a page written with
 * the Type Folio. The device stores that text in the scene (`root_text`) rather than in a PDF, and
 * the difference ends there -- it is still a document with somebody's marks on it.
 */
export type DigestSource =
	| {
			kind: "pdf";
			bytes: Uint8Array;
			/**
			 * The original `.epub`, for a document the device rendered from one. That conversion loses
			 * letters, so neither the text under a highlight nor the name of a section is always what
			 * the author wrote (spec §2); this is the only copy that is. Called at most once, and only
			 * when there is something for it to fix -- a book is a megabyte nobody should fetch for a
			 * page of ink with no heading and no quote on it.
			 */
			book?: () => Promise<EpubBook | null>;
	  }
	| { kind: "typed-text" };

/** What one page's annotations are placed against; the two sources differ in nothing else. */
interface PageGeometrySource {
	/** Every heading in the document, before ordering. */
	headings: PdfHeading[];
	read(page: DigestPageInput): Promise<{ frame: DeviceCanvas; pageText: PdfPageText | null; fit: PageFit | null }>;
	/** What the note calls a page of the document, `pageLabelOf`'s rule for a page it may never have read: its label, else its 1-based number. */
	label(sourceIndex: number): Promise<string>;
}

/** The source PDF's text layer, read through pdf.js -- the original path, unchanged. */
async function pdfTextSource(bytes: Uint8Array, device: DeviceCanvas, state: BuildState): Promise<PageGeometrySource> {
	let document: PdfTextDocument | null = null;
	try {
		document = await (state.deps.loadText ?? loadPdfText)(bytes);
	} catch (error) {
		state.warnings.push(`The PDF's text layer could not be opened (${describeError(error)}).`);
	}
	// A null document is the reader's soft fail (pdf.js unavailable, or a PDF it cannot open). The
	// digest still gets written, but with no sentence context and no anchors, so it is said out loud.
	if (!document) {
		state.warnings.push("The PDF's text could not be read; highlights quote the text recorded on the device and margin notes are not anchored.");
	}

	let headings: PdfHeading[] = [];
	if (document) {
		try {
			headings = await document.headings();
		} catch (error) {
			state.warnings.push(`The PDF's section headings could not be read (${describeError(error)}); margin notes are anchored without them.`);
		}
	}

	return {
		headings,
		read: async (page) => {
			const pageText = await readPageText(document, page, state.warnings);
			const frame = pageText ? pageFrame(pageText.width, pageText.height, device) : device;
			return {
				frame,
				pageText,
				// The same scene the renderer is handed, measured the same way, so a region names the place
				// on the page the embed actually drew rather than the one the source page had.
				fit: pageText ? annotatedPageFit(page.scene, frame) : null,
			};
		},
		// Read quietly: the page is a neighbour, not one of this digest's, and a page the reader never
		// marked has nothing to report (see `readPageText`).
		label: async (sourceIndex) => (await document?.page(sourceIndex).catch(() => null))?.label ?? String(sourceIndex + 1),
	};
}

/**
 * The scene's own typed text.
 *
 * Read in the frame `renderPagesToPdf` draws each page in, which is the whole of what makes this
 * work: the text, the highlights over it and the handwriting beside it are one scene in one frame,
 * so there is no source page for them to disagree with. The fit is the identity for the same reason
 * -- such a page is sized to its content and drawn 1:1, never shrunk onto a sheet it has to fit.
 */
function typedTextSource(pages: DigestPageInput[], device: DeviceCanvas): PageGeometrySource {
	const frameOf = (page: DigestPageInput) => (page.scene ? notebookPageFrame(page.scene, device) : device);
	return {
		headings: pages.flatMap((page) => (page.scene ? sceneHeadings(page.scene, frameOf(page), page.sourceIndex) : [])),
		read: async (page) => {
			const frame = frameOf(page);
			const pageText = page.scene ? sceneTextPage(page.scene, frame, String(page.embedPage)) : null;
			return {
				frame,
				pageText,
				fit: pageText ? { box: { x: 0, y: 0, width: frame.widthPt, height: frame.heightPt }, scale: 1, dx: 0, dy: 0 } : null,
			};
		},
		// A notebook has no pages added to a PDF; its pages are numbered.
		label: async (sourceIndex) => String(sourceIndex + 1),
	};
}

/**
 * Builds the whole `## Digest` body for one document -- a PDF the reader annotated, or a page whose
 * text was typed rather than drawn (see `DigestSource`).
 *
 * Nothing fails silently (F18): a PDF whose text cannot be opened, a page without a text layer, a
 * cluster whose OCR threw -- each degrades visibly *and* adds a
 * plain-language line to `warnings`, which the sync engine passes on to `SyncResult.skipErrors`. The
 * build itself carries on; a digest missing one sentence beats a digest missing one annotation, and
 * both beat no digest at all.
 */
export async function buildDigest(
	deps: DigestPipelineDeps,
	params: { source: DigestSource; embedPath: string; pages: DigestPageInput[] },
): Promise<DigestBuild> {
	const { source, embedPath, pages } = params;
	const state: BuildState = { deps, warnings: [], ocrStatuses: [], ocrWarnings: [], ocrRetry: { retryable: false, refused: 0 }, unread: { strokes: 0 } };

	// One device for the whole document: a book is annotated on one reMarkable, and resolving this per
	// page would let a page whose scene declares no screen disagree with its neighbours.
	const device = resolveDeviceCanvas(pages.map((page) => page.scene).filter((scene): scene is RmPage => scene !== null));

	const text = source.kind === "pdf" ? await pdfTextSource(source.bytes, device, state) : typedTextSource(pages, device);

	// The book behind the render, read at most once however many things ask for it: the headings here,
	// and the quotes after the page loop. Headings are needed *during* the loop, so this cannot wait
	// for the loop to say whether there is a quote as well.
	const book = source.kind === "pdf" && source.book ? bookReader(source.book, state) : null;
	const chapters = book && text.headings.length > 0 ? ((await book())?.chapters ?? null) : null;
	const headings = chapters?.length ? text.headings.map((heading) => ({ ...heading, title: chapterName(heading.title, chapters) ?? heading.title })) : text.headings;
	const ordered = orderHeadings(headings);
	const embedPageOfSource = new Map(pages.map((page) => [page.sourceIndex, page.embedPage]));

	const digestPages: DigestPage[] = [];
	const transcribed: DigestPage[] = [];
	for (const page of pages) {
		const { frame, pageText, fit } = await text.read(page);
		const geometry: PageGeometry = {
			frame,
			fit,
			column: pageText ? textColumn(pageText, frame) : null,
			pageText,
			headings: headings
				.filter((heading): heading is PdfHeading & { y: number } => heading.pageIndex === page.sourceIndex && heading.y !== null)
				.map((heading) => ({ title: heading.title, y: heading.y })),
			documentHeadings: ordered,
			embedPageOfSource,
			// Not the mode and not the median: on a page of short paragraphs the commonest gap is a
			// paragraph break, which would report roughly twice the real line height and double every
			// tolerance downstream. `bodyLineSpacing` takes the lower quartile instead, the smallest gap
			// a run of outliers cannot move.
			lineHeightPt: (pageText ? bodyLineSpacing(pageText.lines) : null) ?? FALLBACK_LINE_HEIGHT_PT,
		};
		const built = await buildPage(state, page, geometry, (sourceIndex) => text.label(sourceIndex));
		if (built) digestPages.push(built);
		if (page.transcribed) transcribed.push(transcribedPage(page, geometry));
		// Every page, including one that produced no digest entry at all: the bar counts the pages the
		// unit went through, and an unannotated page still cost a look.
		deps.onPage?.();
	}

	if (book) await correctQuotesAgainstBook(digestPages, book);

	return {
		markdown: renderDigest(embedPath, digestPages),
		pages: digestPages,
		...(transcribed.length > 0 ? { transcribed } : {}),
		warnings: state.warnings,
		ocr: worstOcrStatus(state.ocrStatuses),
		ocrWarnings: state.ocrWarnings,
		ocrRetryable: ocrRetryable(state),
		covered: digestPages.map((page) => page.embedPage),
		unreadHandwriting: state.unread.strokes,
	};
}

/**
 * Reads the book once, for everyone who asks, and says once when it cannot be read.
 *
 * A book that cannot be read is a source failing and is reported; both the quotes and the chapter
 * names then stay as the device rendered them, which is the whole degradation (spec §3).
 */
function bookReader(load: () => Promise<EpubBook | null>, state: BuildState): () => Promise<EpubBook | null> {
	let read: Promise<EpubBook | null> | null = null;
	return () =>
		(read ??= load().then(
			(book) => {
				if (book === null) state.warnings.push("The book's own text could not be read; quotes and chapter names keep what the device recorded.");
				return book;
			},
			(error: unknown) => {
				state.warnings.push(`The book's own text could not be read (${describeError(error)}); quotes and chapter names keep what the device recorded.`);
				return null;
			},
		));
}

/**
 * Re-spells every quote in the book's own words, where it can be found there.
 *
 * A quote that cannot be located is left exactly as the device recorded it, without a warning: the
 * device's text is not known to be wrong, and a line per unmatched quote would report a problem the
 * reader mostly does not have.
 */
async function correctQuotesAgainstBook(pages: DigestPage[], book: () => Promise<EpubBook | null>): Promise<void> {
	const highlights = pages.flatMap((page) => page.highlights);
	if (highlights.length === 0) return;

	const text = (await book())?.text;
	if (text === undefined) return;

	for (const highlight of highlights) {
		const corrected = correctQuote(highlight.sentence, highlight.marked, text);
		if (!corrected) continue;
		highlight.sentence = corrected.sentence;
		highlight.marked = corrected.marked;
	}
}
