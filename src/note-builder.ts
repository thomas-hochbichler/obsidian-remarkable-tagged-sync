import { ACTIONS_BEGIN, ACTIONS_END, withoutTasks } from "./note-tasks";
import type { OcrPageStatus } from "./ocr-backend";

export type OcrStatus = "ok" | "failed" | "skipped" | "unavailable";
/**
 * A transcription backend's id. Open by design: the registry decides which ids exist in a given
 * build, so the core cannot know the list. It was a closed union of every provider name, which both
 * went stale the moment a backend was added and published that list from code that ships to
 * everyone. Validity is answered by `isRegisteredOcrBackend`, not by this type.
 */
export type OcrBackend = string;

/**
 * One page's highlighted quotes, render-ready: sorted, normalized, non-empty (see the sync-engine's
 * collection). Rendered under a `###` heading that links into the embedded PDF page.
 */
export interface HighlightGroup {
	/** Callout-title label: the notebook page ordinal, or the note's `pageIndex` for a page-level note. */
	pageLabel: number;
	/** The `#page=` anchor into the embed: the page ordinal for a notebook-level note, `1` for a single-page embed. */
	embedPage: number;
	/** Ordered, normalized, non-empty highlighted quotes on the page. */
	quotes: string[];
}

/**
 * Everything the note itself needs. Sync-relevant attributes (identity, hashes, timestamps, OCR
 * status) live solely in the `data.json` index now, never in the note -- so a synced note carries
 * zero user-visible frontmatter. `docId`/`pageId`/`tag` remain only to disambiguate a brand-new
 * note's filename on a collision (see `resolveFreePath`).
 */
export interface NoteFields {
	docId: string;
	pageId: string | null;
	pageIndex: number | null;
	tag: string;
	source: string;
	/** Full vault path to the rendered PDF (from the attachment writer). */
	embedPath: string;
	/** Per-page highlighted quotes, in reading order. Empty when the unit has no text highlights. */
	highlights: HighlightGroup[];
	transcript: string;
	/**
	 * The `## Digest` body of an annotated PDF. When non-empty it replaces both the highlights and the
	 * transcript section: a digest already carries every highlight with its surrounding sentence, so
	 * rendering those beside it would only duplicate them.
	 */
	digest: string;
	/**
	 * The `Zotero: …` line of the ownership callout, or null for a document that is not linked to a
	 * Zotero item (spec §4). Built by `zotero-note.ts`; a finished line here, because what it says is
	 * Zotero's business and where it goes is this module's.
	 */
	zoteroLine: string | null;
	/** Set for a document the vault sent (send spec §6.2, §6.3), absent for everything else on the tablet. */
	sent?: SentNote;
	/**
	 * The Actions block (`renderActions`), or ""/absent for a note without one: Actions off, not
	 * allowed, or no item on the note's pages. A finished block here, as `digest` is: what it says is
	 * `actions.ts`'s business and where it goes is this module's.
	 */
	actions?: string;
}

/**
 * What the note of a document the vault sent carries beyond any other: its name ends `— marked up`,
 * so the vault never holds two notes of the origin's name, and its callout names the origin.
 */
export interface SentNote {
	/** The callout's `Sent from …` line ({@link originLine}), or null for a record this build cannot read. */
	originLine: string | null;
	/** The send's date, `YYYY-MM-DD` in local time: what a name taken by another document's note takes first. */
	sentOn: string;
	/** This document's own notes under its other mapped tags. A name one of them holds goes straight to the ladder. */
	ownNotes: readonly string[];
}

export interface NoteStore {
	read(path: string): Promise<string | null>;
	/**
	 * Whether anything at all occupies this path -- a note, a note whose name differs only in case,
	 * or a folder.
	 *
	 * Deliberately not `read(path) !== null`. `read` asks Obsidian's file index, which is an
	 * exact-string map; `Vault.create` asks the filesystem, which folds case on macOS and Windows.
	 * Asking the first and writing through the second is how the plugin used to pick a name it had
	 * just proved was free and then throw "File already exists." on it, once, and on every sync of
	 * that notebook afterwards.
	 */
	exists(path: string): Promise<boolean>;
	write(path: string, content: string): Promise<void>;
	ensureFolder(path: string): Promise<void>;
	/** Renames/moves an existing note, preserving vault backlinks. No-op if `fromPath` doesn't exist. */
	move(fromPath: string, toPath: string): Promise<void>;
}

const ILLEGAL_FILENAME_CHARS = /[\\/:*?"<>|]/g;
// Obsidian's own `normalizePath` rewrites both of these to an ordinary space before it writes, and
// `getFileByPath` does NOT normalize -- it is a raw lookup. So a name that still carries one is a
// name the plugin computed, Obsidian silently changed on the way to disk, and no later lookup of the
// stored path can find again. An EPUB's title metadata carries these routinely.
const NON_BREAKING_SPACES = /[\u00A0\u202F]/g;
// Windows refuses these outright, and Obsidian enforces it on Windows only. Applied on every
// platform on purpose: a vault synced between a Mac and a PC has to produce the same filename on
// both, and the alternative is one note per machine.
const WINDOWS_RESERVED_NAMES = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
// Leaves room for a " — Page 999" or " (abcdef)" suffix and the ".md" extension under typical
// filesystem limits. Counted in UTF-8 bytes, not characters: ext4 caps a name component at 255
// bytes, so 200 accented or CJK characters (403 / 603 bytes) fail with ENAMETOOLONG on Linux --
// measured 2026-08-23. APFS counts 255 characters and NTFS 255 UTF-16 units; both are looser, so
// the byte count is the one cap that holds everywhere.
const MAX_BASENAME_BYTES = 200;

// No begin marker: the managed block always starts at the top of the body (`buildNoteContent` writes
// frontmatter, block, then whatever follows), so marking the start said nothing the position did not
// already say -- and it cost a line of visible clutter in Live Preview, right above a callout saying
// the same thing. Dropping it also closes a small hole: text typed *above* the old marker fell
// outside the block, hashed to no change, and was silently overwritten. It is now part of the block,
// so it registers as an edit and freezes the note instead.
const FENCE_END = "<!-- tagged-sync:end -->";
// What ends a section: the closing fence, or the Actions block's begin marker. The block stands
// after the sections, but it is found by its markers and never by its position, so a later note
// template may put it elsewhere -- and its lines must never be read back as page text.
const SECTION_END = `(?:${ACTIONS_BEGIN}|${FENCE_END})`;
// The transcript body inside the managed block: everything between the "## Transcript" heading and
// whatever ends the section. Non-greedy so it stops at the first one (see buildManagedBlock).
const TRANSCRIPT_RE = new RegExp(`(## Transcript\\n)[\\s\\S]*?(\\n${SECTION_END})`);
// The transcript's body alone, for reading it back out (see `readTranscript`).
const TRANSCRIPT_BODY_RE = new RegExp(`## Transcript\\n([\\s\\S]*?)\\n${SECTION_END}`);
// The whole section including its leading newline -- for removing it when a transcript goes away.
const TRANSCRIPT_SECTION_RE = new RegExp(`\\n## Transcript\\n[\\s\\S]*?(?=\\n${SECTION_END})`);
// The digest body inside the managed block: everything between the "## Digest" heading and whatever
// ends the section -- the transcript heading that may follow it, or the closing fence.
const DIGEST_BODY_RE = new RegExp(`## Digest\\n([\\s\\S]*?)\\n(?:## |${SECTION_END})`);
const FRONTMATTER_RE = /^---\n[\s\S]*?\n---\n?/;
// Where the managed block's sections end: right above the Actions block when it stands last, as
// `buildManagedBlock` writes it, else right above the closing fence. The block is group 1.
const SECTIONS_END_RE = new RegExp(`\\n(?:(${ACTIONS_BEGIN}(?:(?!${ACTIONS_BEGIN})[\\s\\S])*?${ACTIONS_END}\\n))?${FENCE_END}`);
// The whole note is the plugin's, and Reading View has to say so: the fence markers are HTML
// comments and render as nothing, so a reader saw no line between what a sync rewrites and what it
// keeps. Collapsed (`]-`), because it sits above the content of every note the user reads daily.
const OWNERSHIP_CALLOUT =
	"> [!info]- Generated by Tagged Sync — do not edit\n" +
	"> Every sync rewrites this note. Keep your own thoughts in a separate note and link back to this one.";
// The callout's extra line in a note with an Actions block: what the user changes on its tasks is no edit
// (`withoutTasks`).
const ACTIONS_CALLOUT_LINE = "Under Actions you can tick, reword and reschedule tasks. Any other edit stops updates.";
// The line and the one 1.13.0 wrote, as `tickingCallout` takes them out before it writes the first.
const ACTIONS_CALLOUT_LINES: readonly string[] = [ACTIONS_CALLOUT_LINE, "Ticking a task under Actions is safe. Any other edit stops updates."].map((line) => `> ${line}`);
// `[!warning]` rather than the `[!quote]` the highlights use: same callout vocabulary, and the one
// place in the transcript where the note is reporting a problem rather than content.
export const FAILED_PAGE_CALLOUT ="> [!warning] Could not read this page";
// The embed the managed block was written with, for a caller that has the note but not the sync's
// attachment path (see `reTranscribeAll`). Matches the `![[...]]` line `buildManagedBlock` writes.
const EMBED_RE = /!\[\[([^\]\n]+)\]\]/;

/**
 * Makes a title safe to be part of a vault filename: filesystem-illegal chars (`/ \ : * ? " < > |`)
 * become `-`, and the name is left in the exact form Obsidian would write it in.
 *
 * That last part is the whole reason the last three steps exist. `Vault.create` runs the path
 * through `normalizePath` -- non-breaking spaces to ordinary ones, then NFC -- while every lookup
 * (`getFileByPath`, `getFolderByPath`) compares the raw string. A name this function leaves in a
 * form `normalizePath` would change is therefore a note the plugin writes once and can never find
 * again: the next sync reads its own stored path, gets nothing, decides the note was deleted, writes
 * it a second time, and `create` throws "File already exists." on a path that looks identical to the
 * one it just asked for. Read out of obsidian-1.13.7's app.js, not assumed.
 */
export function sanitizeFilenamePart(name: string): string {
	const sanitized = name
		.replace(ILLEGAL_FILENAME_CHARS, "-")
		.replace(NON_BREAKING_SPACES, " ")
		.normalize("NFC")
		.trim();
	const capped = capUtf8Bytes(sanitized, MAX_BASENAME_BYTES).trim();

	// Windows rejects a name ending in a dot, and `trim()` does not remove one. A title that is
	// nothing but dots would leave an empty name -- and a filename starting with "." is hidden --
	// so it falls back to the same `-` the illegal characters become.
	const withoutTrailingDots = capped.replace(/\.+$/, "").trim();
	const base = withoutTrailingDots === "" ? "-" : withoutTrailingDots;

	return WINDOWS_RESERVED_NAMES.test(base) ? `${base}-` : base;
}

/**
 * Cuts `name` to at most `maxBytes` of UTF-8. The cut lands between characters: iterating code
 * points keeps surrogate pairs whole, and a combining mark that does not fit takes its base
 * character with it -- a stranded mark at the end of a filename renders as garbage.
 */
function capUtf8Bytes(name: string, maxBytes: number): string {
	let bytes = 0;
	let cut = 0;
	for (const ch of name) {
		const cp = ch.codePointAt(0)!;
		bytes += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
		if (bytes > maxBytes) break;
		cut += ch.length;
	}
	if (cut >= name.length) return name;
	while (cut > 0 && /\p{M}/u.test(String.fromCodePoint(name.codePointAt(cut)!))) {
		const before = name.charCodeAt(cut - 1);
		cut -= before >= 0xdc00 && before <= 0xdfff ? 2 : 1;
	}
	return name.slice(0, cut);
}

/**
 * `<notebook>` for a notebook-level note, `<notebook> — Page N` for a page-level one, and
 * `<document> — marked up` for the one note of a document the vault sent (send spec §6.2) -- which
 * otherwise would be named exactly like the note it was printed from.
 */
export function deriveBaseName(notebookName: string, pageIndex: number | null, sent = false): string {
	const sanitized = sanitizeFilenamePart(notebookName);
	if (sent) return `${sanitized} — marked up`;
	return pageIndex === null ? sanitized : `${sanitized} — Page ${pageIndex}`;
}

/** What starts the origin line inside the callout; the hand-edit check knows the line by it. */
const SENT_LINE_START = "Sent from ";

// A wikilink reads `#` as a heading, `^` as a block, `|` as the display text and the brackets as its
// own end, so a path holding one of them gets a Markdown link instead.
const WIKILINK_BREAKERS = /[#^[\]|]/;

/**
 * The callout line that names a sent document's origin (send spec §6.3): a link while the file is in
 * the vault, its name as text once it is gone.
 *
 * The link carries the full vault path -- a note without `.md`, a PDF with its extension, as Obsidian
 * writes them -- and the file's name as display text. Obsidian keeps either kind of link right
 * through a rename; the hand-edit check leaves the line out for exactly that reason.
 */
export function originLine(origin: string, inVault: boolean, sentOn: string): string {
	const file = origin.slice(origin.lastIndexOf("/") + 1);
	const name = file.replace(/\.[^.]*$/, "");
	if (!inVault) return `${SENT_LINE_START}"${name}" on ${sentOn} — no longer in the vault`;
	if (WIKILINK_BREAKERS.test(origin)) return `${SENT_LINE_START}[${name.replace(/[[\]]/g, "\\$&")}](<${origin}>) on ${sentOn}`;
	return `${SENT_LINE_START}[[${origin.replace(/\.md$/, "")}|${name}]] on ${sentOn}`;
}

/**
 * Renders the `## Highlights` section body (a leading blank line + the heading + one `###` page
 * heading per page), or "" when there are no highlights (no empty heading). The page heading is a
 * link into the embedded PDF page and carries one `- <quote>` bullet per highlight.
 *
 * The `> [!quote]` callout this used to be went with the digest's boxes (digest-presentation ticket
 * 04): a page of them read as a stack of boxes, in the same vault and often the same folder as a
 * digest that no longer has any. The bullets stay, though -- these quotes are fragments, not
 * sentences (median 49 characters over the fixture, up to nine on one page), and a list is the
 * honest form for a list of fragments. This section is a fallback surface, reached only by a unit
 * with no digest: where there is one, the digest carries the quotes of the pages it covers and
 * `renderTranscript` folds the rest in under the page they were made on (issue #115, ticket 05).
 */
function renderHighlights(embedPath: string, groups: HighlightGroup[]): string {
	if (groups.length === 0) return "";
	const sections = groups.map((group) => `${pageHeading(embedPath, group.embedPage, group.pageLabel)}\n\n${quoteBullets(group.quotes)}`);
	return `## Highlights\n\n${sections.join("\n\n")}`;
}

/** The one link vocabulary both sections use: a `###` heading linking into the embedded page. */
function pageHeading(embedPath: string, embedPage: number, pageLabel: number): string {
	return `### [[${embedPath}#page=${embedPage}|Page ${pageLabel}]]`;
}

/** Quotes as a bullet list -- the honest form for a list of fragments; see `renderHighlights`. */
function quoteBullets(quotes: string[]): string {
	return quotes.map((quote) => `- ${quote}`).join("\n");
}

/**
 * What became of one page, from the transcript's point of view. The backend's own three outcomes,
 * plus one the backend never sees: a page whose typed text went to the digest instead.
 *
 * `"typed"` is not transcribed and not blank, and the note has to say so in its own words -- calling
 * it `"skipped"` would print "No text on page 4" over a page that is nothing but text.
 */
export type TranscriptPageStatus = OcrPageStatus | "typed";

/**
 * One page of a unit, ready to render: its labels, what became of it, and its text. One entry per
 * page the transcript speaks about -- including pages that never reached a backend -- so the summary
 * lines can name them.
 *
 * A page the digest carries is *absent* rather than listed: it is already in the note, under
 * `## Digest`, and naming it here as well would tell the reader to go and look at a page whose
 * quotes are printed right above (issue #115, ticket 01).
 */
export interface TranscriptPage {
	/** The notebook page ordinal a human reads. */
	pageLabel: number;
	/** The `#page=` anchor into the embed; `1` for a single-page embed. */
	embedPage: number;
	status: TranscriptPageStatus;
	/** The page's transcript. Empty unless `status` is "ok". */
	text: string;
}

/** The parts of a transcript that only some units have. Optional so the common call stays three arguments. */
export interface TranscriptExtras {
	/**
	 * Quotes to print under their own page heading, above that page's transcribed ink, merged by
	 * `pageLabel`. Empty for a unit whose highlights render as their own `## Highlights` section --
	 * a quote belongs in exactly one of the two (issue #115, ticket 05).
	 */
	highlights?: HighlightGroup[];
	/**
	 * How many pages the *unit* covers, when that is more than `pages.length`. A digest takes pages
	 * out of the list, so the "one page needs no heading" shortcut below cannot read the unit's size
	 * off the list any more: a 5-page notebook with 4 pages in its digest would drop the heading of
	 * the one page left and leave the reader unable to tell which page it was.
	 */
	unitPages?: number;
}

/** Consecutive labels collapse to `a–b` from three up; a pair stays two entries, which reads no worse and is shorter. */
function collapseRuns(labels: number[]): string[] {
	const parts: string[] = [];
	for (let i = 0; i < labels.length; ) {
		let end = i;
		while (end + 1 < labels.length && labels[end + 1] === labels[end] + 1) end++;
		if (end - i + 1 >= 3) parts.push(`${labels[i]}–${labels[end]}`);
		else for (let k = i; k <= end; k++) parts.push(String(labels[k]));
		i = end + 1;
	}
	return parts;
}

/**
 * Renders the `## Transcript` body, page by page.
 *
 * A page that produced text gets a `###` heading linking into the embedded PDF page -- character for
 * character the form `renderHighlights` emits, so the managed block has one link vocabulary and not
 * two. Numbering follows the pages, so it *jumps*: a 5-page PDF written on 1, 3 and 5 shows Page 1,
 * Page 3, Page 5.
 *
 * Pages with nothing to read get no heading. They are named once, on an italic line after the last
 * page -- a footnote, not a headline, because on an ordinary notebook most pages are blank and a
 * callout would shout every time. A PDF page never drawn on and a notebook page whose transcription
 * came back empty are the same fact to a reader, so the note does not distinguish them.
 *
 * A page that *failed* keeps its heading and says so: a failure is actionable (re-sync, switch
 * backend) where a blank page is not, and it is left out of the summary line rather than named twice.
 *
 * A page of **typed text** gets a second footnote line of its own (issue #115). It is neither read
 * nor blank: the digest took it, and its words are legible in the embed above, so the note points
 * there rather than having a model guess at text that is already text.
 *
 * `extras.highlights` are quotes the digest is not carrying, printed as bullets above the page's own
 * transcribed ink. The two are told apart by their form -- the device's exact words are a list of
 * fragments, what was read off the ink is a paragraph -- rather than by a label under every heading,
 * which would be noise on the common page that has only one of them.
 *
 * `pages === null` means the backend had nothing per-page to say (`off`, unavailable, or an arity
 * violation `runOcr` refused to trust). The unlabelled text is returned as-is -- exactly what the
 * note looked like before transcripts were page-anchored.
 */
export function renderTranscript(embedPath: string, pages: TranscriptPage[] | null, fallbackText: string, extras: TranscriptExtras = {}): string {
	if (pages === null) return fallbackText;

	// A unit covering one page needs no heading: `deriveBaseName` already put "— Page 7" in the
	// filename, so a heading repeating it would be noise.
	if ((extras.unitPages ?? pages.length) <= 1) {
		const page = pages[0];
		if (page === undefined) return "";
		// No quotes folded in here, and none are lost: a page note's digest covers its one page, so it
		// never leaves an uncovered highlight behind (ticket 05).
		return pageBody(page, [], typedTextLine([page.pageLabel])).join("\n\n");
	}

	const quotesByLabel = new Map((extras.highlights ?? []).map((group) => [group.pageLabel, group.quotes]));
	const sections: string[] = [];
	const noText: number[] = [];
	const typed: number[] = [];
	for (const page of pages) {
		const quotes = quotesByLabel.get(page.pageLabel) ?? [];
		// A page with a quote on it keeps its heading whatever became of its ink: the quote has to sit
		// somewhere, and "no text on page 2" would be false printed above one.
		if (quotes.length === 0 && (page.status === "skipped" || page.status === "typed")) {
			(page.status === "typed" ? typed : noText).push(page.pageLabel);
			continue;
		}
		const body = pageBody(page, quotes, typedTextLine([page.pageLabel]));
		sections.push(`${pageHeading(embedPath, page.embedPage, page.pageLabel)}\n\n${body.join("\n\n")}`);
	}

	// Footnotes rather than headlines, after the last page: on an ordinary notebook most pages are
	// blank, and a callout would shout every time. Two lines and not one, because a page of typed text
	// is the opposite of a page with no text -- see `TranscriptPageStatus`.
	if (noText.length > 0) {
		const parts = collapseRuns(noText);
		sections.push(noText.length === 1 ? `*No text on page ${parts[0]}.*` : `*No text on pages ${parts.join(", ")}.*`);
	}
	if (typed.length > 0) sections.push(typedTextLine(typed));
	return sections.join("\n\n");
}

/**
 * The line that stands in for a page of typed text: the digest either carried it or found nothing on
 * it, and either way the words are readable in the embed directly above.
 *
 * Not transcribed, deliberately. Rasterising a page that is already text and asking a model to read
 * it back costs one request per page and returns a worse copy of what is right there (measured at
 * 21-28 % CER on the local backends in issue #116).
 */
function typedTextLine(labels: number[]): string {
	const parts = collapseRuns(labels);
	return labels.length === 1
		? `*Page ${parts[0]} is typed text — see the embedded page.*`
		: `*Pages ${parts.join(", ")} are typed text — see the embedded pages.*`;
}

/** One page's rendered parts, quotes first: the device's own words above whatever was read off the ink. */
function pageBody(page: TranscriptPage, quotes: string[], typedLine: string): string[] {
	const parts: string[] = [];
	if (quotes.length > 0) parts.push(quoteBullets(quotes));
	if (page.status === "ok") parts.push(page.text);
	else if (page.status === "failed") parts.push(FAILED_PAGE_CALLOUT);
	else if (page.status === "typed") parts.push(typedLine);
	return parts;
}

/**
 * The note's managed block: the ownership callout, the embed, and up to two sections.
 *
 * A digest no longer stands in for the transcript. Classifying typed text per page rather than per
 * document (issue #115) puts both kinds of page inside one notebook, and a note that can hold only
 * one of the two sections drops whichever it is not -- which is the data loss #115 reported.
 *
 * The digest comes first: it is a summary of the document, and that is the place `## Highlights`
 * held above the reader's own text. It still subsumes the highlights, but only of the pages it
 * covers -- the rest are folded into the transcript by `renderTranscript`, so a unit with a digest
 * never renders a `## Highlights` section of its own (ticket 05).
 */
function buildManagedBlock(fields: NoteFields): string {
	// Inside the callout rather than beside it: the line is about this note's provenance, which is what
	// the callout already says, and outside it would be a loose line above the embed that the reader
	// cannot collapse. It is part of the managed block and therefore part of its hash, so a document
	// that gains its Zotero link -- or loses it -- registers as a change and is rewritten. The origin
	// line of a sent document goes first, for the same reason, and is the one line the hash leaves out.
	const lines = [fields.sent?.originLine ?? null, fields.zoteroLine].filter((line): line is string => line !== null);
	const actions = fields.actions ?? "";
	const embed = `${tickingCallout([OWNERSHIP_CALLOUT, ...lines.map((line) => `> ${line}`)], actions)}\n\n![[${fields.embedPath}]]\n`;
	const sections = [
		fields.digest === "" ? renderHighlights(fields.embedPath, fields.highlights) : `## Digest\n${fields.digest}`,
		// No transcript (backend off/unavailable, or OCR found nothing) -> no empty heading in the note.
		fields.transcript === "" ? "" : `## Transcript\n${fields.transcript}`,
	].filter((section) => section !== "");

	return `${embed}${sections.map((section) => `\n${section}`).join("\n")}\n${actionsAtEnd(actions)}${FENCE_END}`;
}

/**
 * The Actions block where a managed block holds it: last, right above the closing fence, after the
 * render and the transcript (the user's order: the PDF, then the transcript, then the Actions). No blank
 * line above it, as above the fence: the block's begin marker ends the section before it
 * (`SECTION_END`). Inside the managed block, so its hash covers it.
 */
function actionsAtEnd(actions: string): string {
	return actions ? `${actions}\n` : "";
}

/**
 * The callout from its `lines`, with the line about ticking when the note has an Actions block: last, so
 * the origin line stays right below the callout's own two, where the hand-edit check finds it.
 */
function tickingCallout(lines: readonly string[], actions: string): string {
	return [...lines, ...(actions ? [`> ${ACTIONS_CALLOUT_LINE}`] : [])].join("\n");
}

// The callout at the top of a note's body, as `buildManagedBlock` writes it: its lines, then the blank line.
const TOP_CALLOUT_RE = /^(>[^\n]*(?:\n>[^\n]*)*)\n\n/;
// The Actions block wherever it stands, found by its markers, with the line breaks after it.
const ACTIONS_BLOCK_AT_RE = new RegExp(`${ACTIONS_BEGIN}[\\s\\S]*?${ACTIONS_END}(\\n*)`);

/**
 * Whether a note has a place for an Actions block: its block's markers, wherever they are, or the callout
 * at the top of its body and the closing fence the block goes above. A note with text above its callout
 * and no block, or one from before 1.1.0 without the callout, has none.
 */
export function hasActionsPlace(content: string): boolean {
	const body = content.slice(content.match(FRONTMATTER_RE)?.[0].length ?? 0);
	return ACTIONS_BLOCK_AT_RE.test(body) || (TOP_CALLOUT_RE.test(body) && body.includes(FENCE_END));
}

/**
 * The note with `actions` as its Actions block, written as a sync writes it: the block right above the
 * closing fence (`actionsAtEnd`), or none for "", and the callout's line about ticking with it. A block
 * found anywhere else -- above the embed, where notes written before the block moved down have it -- is
 * taken out, so a note holds one block, in its place. The callout's other lines stay as they are. A note
 * without a place for one (`hasActionsPlace`) stays as it is.
 */
function withActions(content: string, actions: string): string {
	const frontmatter = content.match(FRONTMATTER_RE)?.[0] ?? "";
	const body = content.slice(frontmatter.length);
	// Every note an Actions block was ever written into has the fence: one without has no place to move to.
	if (!hasActionsPlace(content) || !body.includes(FENCE_END)) return content;
	const top = TOP_CALLOUT_RE.exec(body);
	const callout = top === null ? "" : `${tickingCallout(top[1].split("\n").filter((line) => !ACTIONS_CALLOUT_LINES.includes(line)), actions)}\n\n`;
	const rest = (top === null ? body : body.slice(top[0].length)).replace(ACTIONS_BLOCK_AT_RE, "");
	const end = rest.indexOf(FENCE_END);
	return `${frontmatter}${callout}${rest.slice(0, end)}${actionsAtEnd(actions)}${rest.slice(end)}`;
}

/**
 * True for a unit whose managed block would be the ownership callout and the embed and nothing else.
 *
 * The negation of `buildManagedBlock`'s sections, and it lives here so that one place owns the
 * question "does this render to anything?". Asking it in the sync engine would mean re-deriving
 * which of the three inputs becomes a section -- two places reasoning about the same shape and
 * drifting apart is how #115 happened.
 *
 * An empty block is not a loss by itself: it is also what an ordinary note looks like with
 * transcription off. What the caller does about it is `writeUnit`'s business (ticket 04).
 */
export function isEmptyManagedBlock(fields: NoteFields): boolean {
	return fields.digest === "" && fields.highlights.length === 0 && fields.transcript === "";
}

/**
 * FNV-1a, as 8 lowercase hex chars. Used to answer "is this still exactly what we wrote?" for a
 * managed block, and to derive stable ids for digest entries, so collision resistance is not the
 * property that matters -- and a wrong answer costs a skipped update with a message, never a lost
 * note. Hand-rolled because the plugin bundles no hashing dependency and node's crypto is not
 * available everywhere.
 */
export function hashString(text: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(16).padStart(8, "0");
}

/** Everything up to and including the closing fence, or -1 when the note carries no fence at all. */
function fenceEndOffset(body: string): number {
	const index = body.indexOf(FENCE_END);
	return index === -1 ? -1 : index + FENCE_END.length;
}

/**
 * The managed block as it currently sits in `content`: the body from its first character to the
 * closing fence, frontmatter excluded. Null when the fence is gone.
 *
 * A note written before the fence lost its begin marker yields that marker as part of the block,
 * which is exactly right -- it is what the last sync wrote, so the block still hashes to the value
 * stored on its row and is regenerated rather than mistaken for a hand edit.
 */
export function extractManagedBlock(content: string): string | null {
	const body = content.slice(content.match(FRONTMATTER_RE)?.[0].length ?? 0);
	const end = fenceEndOffset(body);
	return end === -1 ? null : body.slice(0, end);
}

/**
 * Hash of the managed block these fields render to. Stored on the index row at write time, so the
 * next sync can tell its own output from a block the user has edited by hand.
 */
export function managedBlockHash(fields: NoteFields): string {
	return blockHashOf(buildManagedBlock(fields));
}

/**
 * Hash of a block read back off disk, for comparison against a row's stored {@link managedBlockHash}.
 * Leaves out what the hand-edit check must not see: a sent document's origin line, and the task lines
 * of an Actions block with what stands beneath them (`withoutTasks`), which the check looks at one by one
 * (`noteTasks`).
 */
export function blockHashOf(block: string): string {
	return hashString(withoutTasks(withoutOriginLine(block)));
}

/**
 * The block as the hand-edit check sees it: without a sent document's origin line (send spec §11 P1).
 *
 * Obsidian rewrites the link in that line when the origin is renamed, and hashed, its rewrite read as
 * the user's own edit -- the note was never written again (§12 F5, reproduced in the engine's tests).
 * The line is recomputed at every write anyway. Only the line right below the callout's own two is
 * taken, so a quoted "Sent from" anywhere in a transcript stays an edit, and a block without such a
 * line hashes exactly as before.
 */
function withoutOriginLine(block: string): string {
	const start = `${OWNERSHIP_CALLOUT}\n> ${SENT_LINE_START}`;
	if (!block.startsWith(start)) return block;
	const rest = block.slice(start.length);
	return `${OWNERSHIP_CALLOUT}${rest.slice(rest.search(/\n|$/))}`;
}

interface ParsedNote {
	/** Any leading `---…---` block, captured verbatim so it survives untouched (old notes keep their frontmatter; the plugin stops managing it). Empty string when there is none. */
	rawFrontmatter: string;
	/**
	 * Content after the managed fence (or the whole body, if the fence is missing/malformed). New
	 * notes no longer offer this region -- the note is the plugin's, and own text belongs in a note
	 * of the user's own -- but whatever an older version invited them to write here is still carried
	 * through every re-write, because deleting a user's own words is the one loss with no undo.
	 */
	freeArea: string;
}

function parseNote(content: string): ParsedNote {
	const frontmatterMatch = content.match(FRONTMATTER_RE);
	const rawFrontmatter = frontmatterMatch ? frontmatterMatch[0] : "";
	const body = frontmatterMatch ? content.slice(frontmatterMatch[0].length) : content;

	// No trailing \n? -- the free area (including its leading blank line) starts right after "end -->"
	// and must be captured whole, or repeated re-syncs erode its separator by one newline each time.
	const end = fenceEndOffset(body);
	const freeArea = end === -1 ? body : body.slice(end);

	return { rawFrontmatter, freeArea };
}

/**
 * Builds the full note text: freshly rendered managed block + preserved free area, with no
 * frontmatter of its own. A brand-new note is frontmatter-free; a re-written old note keeps whatever
 * frontmatter it already had, verbatim (the plugin no longer writes or manages any).
 */
export function buildNoteContent(fields: NoteFields, existingContent: string | null): string {
	const parsed = existingContent !== null ? parseNote(existingContent) : null;

	const managedBlock = buildManagedBlock(fields);
	const rawFrontmatter = parsed ? parsed.rawFrontmatter : "";
	// A brand-new note ends at the fence, bar the trailing newline: nothing invites writing below it.
	const freeArea = parsed ? parsed.freeArea : "\n";

	return `${rawFrontmatter}${managedBlock}${freeArea}`;
}

/**
 * The first path in `folder` no file yet occupies, for a brand-new unit. There's no in-note identity
 * left to compare, so a new unit never reuses or overwrites an occupied path (a user's file, or a
 * fence-bearing note whose index row was lost) -- per Approach A, a lost index yields a duplicate,
 * never a clobber. Suffixes escalate: `<base> (tag)` disambiguates two tags of the same unit routed
 * to one folder; `(docId6)` backs it up for two different notebooks sharing a name; a numeric tail
 * guarantees termination when even those collide. Once chosen, the path is persisted in the index
 * and reused via `existingPath`.
 *
 * "Occupies" is `store.exists`, not `store.read`: see the interface. A path this returns is one the
 * vault will actually accept, which is the whole difference.
 */
async function resolveFreePath(store: NoteStore, folder: string, baseName: string, tag: string, docId: string, sent?: SentNote): Promise<string> {
	const base = sent === undefined ? baseName : await sentBaseName(store, folder, baseName, sent);
	const suffixes = ["", ` (${sanitizeFilenamePart(tag)})`, ` (${docId.slice(0, 6)})`];

	for (const suffix of suffixes) {
		const path = joinFolder(folder, `${base}${suffix}.md`);
		if (!(await store.exists(path))) return path;
	}
	for (let n = 2; ; n++) {
		const path = joinFolder(folder, `${base} (${n}).md`);
		if (!(await store.exists(path))) return path;
	}
}

/**
 * The name the ladder starts from for a sent document (send spec §6.2). A bare name another
 * document's note holds -- an earlier copy's -- takes the send date, which says "another copy". One
 * this same document's note holds under its other tag does not: a date there would say the same
 * thing falsely, so the ladder's ` (<tag>)` tells the two apart.
 */
async function sentBaseName(store: NoteStore, folder: string, baseName: string, sent: SentNote): Promise<string> {
	const bare = joinFolder(folder, `${baseName}.md`);
	if (!(await store.exists(bare)) || sent.ownNotes.includes(bare)) return baseName;
	return `${baseName} ${sent.sentOn}`;
}

/** Vault paths never start with a slash, so the root ("" after trimming) joins bare. */
function joinFolder(trimmedFolder: string, name: string): string {
	return trimmedFolder === "" ? name : `${trimmedFolder}/${name}`;
}

/** The folder a vault path sits in -- "" for a root-level path, which has no slash to cut at. */
export function parentFolder(path: string): string {
	const cut = path.lastIndexOf("/");
	return cut === -1 ? "" : path.slice(0, cut);
}

/** Writes fields at an already-resolved path -- no collision handling, the caller owns that. */
async function writeNoteAt(store: NoteStore, path: string, fields: NoteFields): Promise<string> {
	const existingContent = await store.read(path);
	const content = buildNoteContent(fields, existingContent);

	// A root-level path has no parent to create; slicing at lastIndexOf would mangle it.
	if (path.includes("/")) await store.ensureFolder(path.slice(0, path.lastIndexOf("/")));
	await store.write(path, content);
	return path;
}

/**
 * Writes a note and returns its path. `existingPath` (the unit's `notePath` from the index) makes
 * this an in-place overwrite -- the index is authoritative, so a note keeps its filename even if the
 * source notebook was renamed on the device (filenames are cosmetic; identity is the row). Without
 * it, the unit is new: derive a filename and take the first free path.
 */
export async function writeNote(store: NoteStore, folder: string, fields: NoteFields, existingPath?: string | null): Promise<string> {
	if (existingPath != null) return writeNoteAt(store, existingPath, fields);

	const trimmedFolder = folder.replace(/\/+$/, "");
	const baseName = deriveBaseName(fields.source, fields.pageIndex, fields.sent !== undefined);
	const path = await resolveFreePath(store, trimmedFolder, baseName, fields.tag, fields.docId, fields.sent);
	return writeNoteAt(store, path, fields);
}

/**
 * Moves an existing note to a new folder (preserving vault backlinks via the store's `move`), then
 * rewrites it in place. Used when a unit's routing tag changes to a different folder-tag, so the
 * note keeps its history instead of being orphaned + duplicated. The target goes through the same
 * first-free-path resolution as a fresh write, so a rename landing on a path some unrelated note
 * already occupies gets suffixed rather than clobbering it -- except when the natural target *is*
 * `fromPath` (two tags both routing to the same folder): that's the note's own path, not a foreign collision.
 */
export async function moveNote(store: NoteStore, fromPath: string, toFolder: string, fields: NoteFields): Promise<string> {
	const trimmedFolder = toFolder.replace(/\/+$/, "");
	const baseName = deriveBaseName(fields.source, fields.pageIndex, fields.sent !== undefined);
	const candidatePath = joinFolder(trimmedFolder, `${baseName}.md`);

	const toPath = candidatePath === fromPath ? candidatePath : await resolveFreePath(store, trimmedFolder, baseName, fields.tag, fields.docId, fields.sent);

	if (fromPath !== toPath) {
		if (trimmedFolder !== "") await store.ensureFolder(trimmedFolder);
		await store.move(fromPath, toPath);
	}
	return writeNoteAt(store, toPath, fields);
}

/** Whether a note says one of its pages could not be read: that page's text is missing from it. */
export function hasUnreadPage(content: string): boolean {
	return content.includes(FAILED_PAGE_CALLOUT);
}

/**
 * The transcript a note already carries, or null when it has none (no section, or the note is gone).
 *
 * The mirror of `updateTranscript`, and it exists for the same reason the section is addressable at
 * all: a re-render triggered by a renderer change alone has a perfectly good transcript already, and
 * re-running the backend to get the same text back would bill a metered backend for nothing.
 */
export function readTranscript(content: string): string | null {
	return content.match(TRANSCRIPT_BODY_RE)?.[1] ?? null;
}

/**
 * The embed pages a note's `## Digest` carries, in the order they appear.
 *
 * The note's copy of what `buildDigest` reported as `covered`, for the re-transcribe path, which
 * holds a note and its pages but builds no digest and so has no other way to tell a page the digest
 * carries from one it saw and found nothing on. Reading it off the note is exact rather than close:
 * `renderDigest` gives every page it carries at least one `#page=` link into the embed -- in the
 * entry, or in the heading when the entry has no section -- and a page with no entry contributes
 * nothing at all.
 */
export function readDigestPages(content: string): number[] {
	const body = content.match(DIGEST_BODY_RE)?.[1] ?? "";
	return [...body.matchAll(/#page=(\d+)\|/g)].map((match) => Number(match[1]));
}

/**
 * The embed a managed note points at, or null when it has none.
 *
 * For the re-transcribe path, which holds a note and its pages but not the sync's attachment folder,
 * and needs the embed path to build the per-page headings.
 */
export function readEmbedPath(content: string): string | null {
	return content.match(EMBED_RE)?.[1] ?? null;
}

/**
 * Rewrites just a note's transcript region (spec §8.4's re-transcribe), leaving the embed, the
 * user's free area, and any frontmatter untouched. Operates on the whole content so it works with or
 * without a leading frontmatter block. The section is grown when a transcript arrives for a note
 * written without one, and removed when a transcript goes away -- an empty "## Transcript" heading
 * never ships. Returns false (a no-op) if the note is gone, has no managed block, or nothing changes.
 *
 * A digest note is left alone unless the caller says otherwise. The refusal exists for annotated
 * PDFs: with margin notes off, growing a transcript into such a note would put the handwriting back
 * as a flat blob, which is the leak the setting is there to prevent (see `SyncDeps.marginNotes`).
 * A notebook is the opposite case -- since #115 its note legitimately carries both sections, and
 * refusing there would leave "Re-transcribe all synced notes" unable to repair the very notes the bug
 * damaged. So the caller, which knows which of the two it holds, decides (ticket 06).
 *
 * `actions`, when given, becomes the note's Actions block in the same write, with the callout's line about
 * ticking, exactly as the sync writes them (`withActions`); "" leaves the note without one.
 */
export async function updateTranscript(store: NoteStore, path: string, transcript: string, options: { allowDigest?: boolean; actions?: string } = {}): Promise<boolean> {
	const content = await store.read(path);
	if (content === null) return false;
	if (!options.allowDigest && extractManagedBlock(content)?.includes("\n## Digest\n")) return false;

	let newContent: string;
	if (TRANSCRIPT_RE.test(content)) {
		// Function replacements so a `$` in the OCR text isn't treated as a replacement pattern.
		newContent =
			transcript === ""
				? content.replace(TRANSCRIPT_SECTION_RE, () => "")
				: content.replace(TRANSCRIPT_RE, (_match, heading: string, fenceEnd: string) => `${heading}${transcript}${fenceEnd}`);
	} else if (transcript !== "" && content.includes(FENCE_END)) {
		// The note was written while transcription was off: grow the section just above the fence end, or
		// above the Actions block that stands there, so the transcript comes before the Actions.
		newContent = content.replace(SECTIONS_END_RE, (_match, block: string | undefined) => `\n## Transcript\n${transcript}\n${block ?? ""}${FENCE_END}`);
	} else {
		return false;
	}

	await store.write(path, options.actions === undefined ? newContent : withActions(newContent, options.actions));
	return true;
}
