// These three used to live in `pro/` and were only exercised by `pro/llm-transcript.test.ts`, which
// `npm test` does not run. The free build's local model backend now depends on all three, so they
// need coverage in the suite that actually gates this repo.

import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { pageOf, stroke } from "../tests/support/crossed-dot-page";
import { FIELDS_PAGE, FORM, FORM_PAGE, WRITTEN } from "../tests/support/form-page";
import {
	ACTIONS_TRANSCRIPTION_PROMPT,
	isUnreachable,
	lineInks,
	LLM_MAX_PARALLELISM,
	NOTE_TRANSCRIPTION_PROMPT,
	pageCount,
	pageParts,
	partText,
	readAgain,
	refusalDetail,
	sanitizeTranscript,
	splitAtTypedText,
	TRANSCRIPTION_PROMPT,
	transcribePages,
	transcriptionPrompt,
	splitTallInk,
	upperFirst,
} from "./llm-transcript";
import { actionsOn, addedSigns, DEFAULT_SIGN_TABLE, type SignRow } from "./actions";
import type { Entitlement } from "./licence-state";
import { NOTE_PADDING_PX, ocrImage } from "./ocr-backend";
import type { RmPage, RmStroke } from "./rm-parser";
import { inkBounds, rasterizePdfInk } from "./page-rasterizer";
import { encodeGrayscalePng } from "./png-encoder";
import { layoutText } from "./text-layout";

function pageWithText(text: string | null): RmPage {
	return {
		layers: [],
		...(text === null ? {} : { text: { posX: -468, posY: 234, width: 936, runs: [{ id: "1:10", text, deleted: 0 }], styles: new Map() } }),
	} as unknown as RmPage;
}

/** The baselines `layoutText` gives this text, so a test can place a stroke above or below one. */
function baselines(text: string): number[] {
	return layoutText(pageWithText(text).text!).lines.filter((line) => line.text.trim() !== "").map((line) => line.yPx);
}

/** One stroke, flat, at the given height -- enough for `splitAtTypedText`, which reads y and nothing else. */
function strokeAt(y: number, id: string) {
	return { layerId: "l", id, timestamp: "1", penType: 0, color: 0, brushSize: 2, points: [{ x: 0, y }, { x: 10, y }] };
}

/** A page whose typed text sits between the given strokes, in the frame `layoutText` lays lines out in. */
function pageWithInkAndText(text: string, strokeYs: number[]): RmPage {
	return {
		...pageWithText(text),
		layers: [{ id: "l", name: null, strokes: strokeYs.map((y, i) => strokeAt(y, `s${i}`)) }],
	} as unknown as RmPage;
}

describe("TRANSCRIPTION_PROMPT", () => {
	/**
	 * Four alternatives were measured against this one and every one was equal or worse. The short
	 * literal arm produced zero headings on every page, lost all bullets on both non-linear pages, and
	 * looped at 836.8 % CER on the mind map. **The boilerplate is load-bearing**, so the pieces that
	 * carry the structure are pinned rather than left to a future tidy-up.
	 */
	it("keeps the clauses the measurement showed were doing the work", () => {
		expect(TRANSCRIPTION_PROMPT).toContain("clean Markdown");
		expect(TRANSCRIPTION_PROMPT).toContain("reading order");
		expect(TRANSCRIPTION_PROMPT).toContain("headings, lists, GFM task lists");
		expect(TRANSCRIPTION_PROMPT).toContain("Do not invent structure");
		// The defence against a commentary preamble is this sentence, not the sanitiser below.
		expect(TRANSCRIPTION_PROMPT).toContain("no commentary, preamble, code fences, or page labels");
	});

	// Every backend sends exactly one image now -- the local model always did, and the cloud adapters
	// joined it so the page boundary comes from the request rather than from the model's goodwill.
	// The plural wording this replaced was already wrong for the local backend.
	it("addresses a single page image", () => {
		expect(TRANSCRIPTION_PROMPT).toContain("this page image");
		expect(TRANSCRIPTION_PROMPT).not.toContain("each of the following");
		// "No page labels" now means what it says: the sync engine attaches the page heading.
		expect(TRANSCRIPTION_PROMPT).not.toContain("separated by a blank line");
	});

	// One prompt, shared verbatim by the six Pro providers and the free local model. A second copy
	// that drifts would silently regress whichever build owns it.
	it("is one string, not a template", () => {
		expect(TRANSCRIPTION_PROMPT).not.toContain("${");
	});
});

describe("what a handwritten page is sent with when Actions is on", () => {
	// The arm `18pp` of ticket 15's measurement, copied byte for byte from the file it was measured with
	// rather than from the production constant: a tidy-up of that constant must turn this red, because
	// the figures (49 of 51 tasks on pages no prompt was chosen on) were made with exactly this string.
	const MEASURED =
		TRANSCRIPTION_PROMPT +
		" Keep what the writer marked. Write struck-through text as ~~text~~. Write a drawn checkbox as - [ ] when it is empty " +
		"and as - [x] when it holds a tick or a cross. Copy the sign a line starts with exactly as drawn: •, X, >, <, ○, —, @. " +
		"The sign stands in place of the list marker: write • text, never - • text. " +
		"Keep @ before a name exactly as written, as in @Anna. " +
		"Transcribe exactly what is written; do not correct spelling or wording." +
		" Never add a Markdown list marker of your own: a line that starts with a drawn sign starts with that sign." +
		" A drawn checkbox is still written as - [ ] or - [x]." +
		" A cross without a box around it is the sign X: write X text, never - text or - [x] text." +
		" For example, six drawn lines, the last two with a box, come out as:\n" +
		"— first note\nX buy milk\n— second note\n• call Anna\n- [ ] water plants\n- [x] pack bags";

	const PRO: Entitlement = { tier: "pro", since: "2026-12-01T00:00:00.000Z", stale: false };
	const TRIAL: Entitlement = { tier: "trial", endsAt: "2027-01-10T00:00:00.000Z" };
	const FREE: Entitlement = { tier: "free", reason: "never-bought" };

	it("sends the measured sign-keeping prompt for a page, with Actions on and allowed", () => {
		expect(transcriptionPrompt("page", { actions: actionsOn(true, PRO) })).toBe(MEASURED);
		expect(transcriptionPrompt("page", { actions: actionsOn(true, TRIAL) })).toBe(MEASURED);
	});

	it("sends today's page prompt word for word with Actions off, or on but not allowed", () => {
		expect(transcriptionPrompt("page", { actions: actionsOn(false, PRO) })).toBe(TRANSCRIPTION_PROMPT);
		expect(transcriptionPrompt("page", { actions: actionsOn(false, TRIAL) })).toBe(TRANSCRIPTION_PROMPT);
		expect(transcriptionPrompt("page", { actions: actionsOn(true, FREE) })).toBe(TRANSCRIPTION_PROMPT);
		expect(transcriptionPrompt("page", { actions: actionsOn(false, FREE) })).toBe(TRANSCRIPTION_PROMPT);
		expect(transcriptionPrompt("page")).toBe(TRANSCRIPTION_PROMPT);
	});

	// No sign may reach Zotero or Readwise: an added page and a margin note go there, so neither ever
	// gets the extended prompt, whatever the switch and the licence say.
	it("never sends it for a page added to a PDF or a margin note", () => {
		for (const entitlement of [PRO, TRIAL, FREE]) {
			for (const on of [true, false]) {
				const actions = actionsOn(on, entitlement);
				expect(transcriptionPrompt("added-page", { actions }), `${entitlement.tier}, switch ${on}`).toBe(TRANSCRIPTION_PROMPT);
				expect(transcriptionPrompt("note", { actions }), `${entitlement.tier}, switch ${on}`).toBe(NOTE_TRANSCRIPTION_PROMPT);
			}
		}
	});

	// Ticket 08: the user's own sign table. The measured list stays whole and the table's other signs
	// follow it in table order; a box adds nothing, because the measured prompt already writes a drawn
	// box as - [ ] or - [x].
	it("names the measured signs and then the sign table's own, the default table giving the measured prompt", () => {
		const prompt = (table: readonly SignRow[]) => transcriptionPrompt("page", { actions: true, signs: addedSigns(table) });
		const bang: SignRow = { sign: "!", kind: "open", tag: "#wichtig" };
		const boxes: SignRow[] = [
			{ sign: "☐", kind: "open", tag: null },
			{ sign: "☑", kind: "done", tag: null },
		];

		expect(prompt(DEFAULT_SIGN_TABLE)).toBe(MEASURED);
		expect(prompt([...DEFAULT_SIGN_TABLE, bang])).toBe(MEASURED.replace("•, X, >, <, ○, —, @.", "•, X, >, <, ○, —, @, !."));
		expect(prompt([...DEFAULT_SIGN_TABLE, ...boxes])).toBe(MEASURED);
		// A sign the measured list already names is not named twice; the table's order decides the rest.
		expect(prompt([{ sign: "?", kind: "open", tag: null }, { sign: "@", kind: "open", tag: "#followup" }, bang])).toBe(
			MEASURED.replace("•, X, >, <, ○, —, @.", "•, X, >, <, ○, —, @, ?, !."),
		);
	});

	// #319, measured on 2026-12-29: without these sentences the 8B wrote a form's columns as a table, and
	// its three tasks were lost. Copied from the measurement, as MEASURED is.
	const FORM_SENTENCES =
		" The page may be a printed form filled in by hand. Write each printed heading as ## heading, and below it the lines written there, one line each. " +
		"Where two areas stand side by side, write the left one first and the right one below it, never a table. Leave out empty checkboxes with nothing written beside them.";

	it("adds the measured sentences on forms for a page shown with its template, and only with Actions on", () => {
		expect(transcriptionPrompt("page", { actions: true }, FORM_PAGE)).toBe(MEASURED + FORM_SENTENCES);
		expect(transcriptionPrompt("page", { actions: true }, WRITTEN)).toBe(MEASURED);
		// Without ink the picture does not show the template either.
		expect(transcriptionPrompt("page", { actions: true }, { ...FORM_PAGE, layers: [] })).toBe(MEASURED);
		expect(transcriptionPrompt("page", {}, FORM_PAGE)).toBe(TRANSCRIPTION_PROMPT);
		expect(transcriptionPrompt("added-page", { actions: true }, FORM_PAGE)).toBe(TRANSCRIPTION_PROMPT);
		expect(transcriptionPrompt("note", { actions: true }, FORM_PAGE)).toBe(NOTE_TRANSCRIPTION_PROMPT);
	});

	it("keeps the template with every piece of a page that is read in pieces", () => {
		const [line] = baselines("typed line");
		const page = { ...pageWithInkAndText("typed line", [line - 100, line + 200]), background: FORM };

		const scenes = splitAtTypedText(page).flatMap((part) => (part.kind === "ink" ? [part.scene] : []));

		expect(scenes.map((scene) => scene.background)).toEqual([FORM, FORM]);
	});
});

describe("what a margin note is sent with", () => {
	/**
	 * The CHANGELOG quotes a measurement of exactly this pair: 6.7 % median CER over the reference set's
	 * 180 line crops, against 18.0 % for what was sent before. No nightly reads a note, so nothing else
	 * notices when either moves and the figure goes on being quoted for something no longer shipped.
	 */
	it("is the prompt and padding the published figure was measured with", () => {
		const sha = createHash("sha256").update(`${NOTE_TRANSCRIPTION_PROMPT}\npadding ${NOTE_PADDING_PX}px`).digest("hex").slice(0, 16);

		expect(sha, "the note prompt or padding changed: measure the reference line crops again, then update the CHANGELOG figure and this hash").toBe("51872b7293c1a5ca");
	});
});

describe("the words a model backend's warning is made of", () => {
	it("counts pages, and leaves a margin note's count out", () => {
		expect(pageCount(1, "page")).toBe("1 page was");
		expect(pageCount(3, "page")).toBe("3 pages were");
		expect(pageCount(1, "note")).toBe("margin notes were");
		expect(upperFirst(pageCount(1, "note"))).toBe("Margin notes were");
	});

	// A digest's lost scenes are the sync's to try again, so a margin note and a page added to the PDF
	// need no command.
	it("names the re-transcribe command for a page and never for a margin note or an added page", () => {
		expect(readAgain("page")).toBe('run "Re-transcribe all synced notes"');
		expect(readAgain("note")).not.toContain("Re-transcribe");
		expect(readAgain("note")).toBe("the next sync reads them again");
		expect(readAgain("added-page")).toBe("the next sync reads them again");
	});

	// An added page goes to the backend alone, as a margin note does, so its count was always 1 -- and
	// the warning is said once for the whole sync, of a PDF that may have lost five.
	it("leaves an added page's count out too", () => {
		expect(pageCount(1, "added-page")).toBe("pages added on the tablet were");
		expect(upperFirst(pageCount(1, "added-page"))).toBe("Pages added on the tablet were");
	});
});

describe("sanitizeTranscript", () => {
	// Qwen3.6-35B-A3B in LM Studio, 2026-10-14: the opening tag stays in the chat template, the
	// thinking and the closing tag come back as the answer.
	it("drops a model's reasoning, with or without its opening tag", () => {
		expect(sanitizeTranscript("The user wants the handwritten text transcribed.\n\n1. **Transcribe line by line:**\n</think>\n\n# Planung\n- a")).toBe("# Planung\n- a");
		expect(sanitizeTranscript("<think>\nIs it 2024 or 2026?\n</think>\n\n1.10.2026 Do")).toBe("1.10.2026 Do");
		// Reasoning and nothing after it: nothing of the page.
		expect(sanitizeTranscript("Hmm, the page is blank.\n</think>")).toBe("");
	});

	it("strips a tight preamble line", () => {
		expect(sanitizeTranscript("Here is the transcript:\n\n# Title")).toBe("# Title");
		expect(sanitizeTranscript("Here are the transcription\n- a")).toBe("- a");
	});

	// Not even the plural. Widening it is how a sanitiser starts eating real first lines, and the
	// prompt is what stops a preamble arriving in the first place.
	it("is tight enough to miss a near-match", () => {
		expect(sanitizeTranscript("Here are the transcriptions\n- a")).toBe("Here are the transcriptions\n- a");
	});

	/**
	 * It matches only *"Here is the transcript"* and nothing looser, and that is the point: the
	 * defence against a descriptive preamble is the prompt, not this. Anyone who widens the pattern
	 * here starts eating the user's first line.
	 */
	it("leaves a descriptive preamble alone", () => {
		const descriptive = "This page contains a shopping list.\n\n- milk";
		expect(sanitizeTranscript(descriptive)).toBe(descriptive);
	});

	it("unwraps an outer markdown fence", () => {
		expect(sanitizeTranscript("```markdown\n# Title\n```")).toBe("# Title");
		expect(sanitizeTranscript("```\n# Title\n```")).toBe("# Title");
	});

	// Seen live on 2026-09-12 from a local model reading a one-word margin note: two hundred empty
	// "```text" blocks, then the word. An empty block carries nothing of the user's.
	it("drops empty fenced blocks wherever they are", () => {
		expect(sanitizeTranscript("```text\n```\n```text\n```\n\nTest")).toBe("Test");
		expect(sanitizeTranscript("- milk\n\n```\n\n```\n- eggs")).toBe("- milk\n\n- eggs");
	});

	// The second live shape, 2026-09-13: a stroke with no words in it came back as "```text" over
	// "``" -- an opener nothing closes, and a line of backticks. Neither is the user's.
	it("drops an opener no closer follows, and a line of nothing but backticks", () => {
		expect(sanitizeTranscript("```text\n``")).toBe("");
		expect(sanitizeTranscript("```text\nTest")).toBe("Test");
		expect(sanitizeTranscript("Notes\n```\n- a\n```")).toBe("Notes\n```\n- a\n```");
	});

	// Biased to under-strip: a stray line is a cheap failure, corrupting a note is not.
	it("never touches a real code block the user wrote on the page", () => {
		const withCode = "Notes:\n\n```python\nprint(1)\n```\n\nmore";
		expect(sanitizeTranscript(withCode)).toBe(withCode);
		expect(sanitizeTranscript("```python\nprint(1)\n```")).toBe("```python\nprint(1)\n```");
	});

	it("survives an empty response", () => {
		expect(sanitizeTranscript("")).toBe("");
		expect(sanitizeTranscript("   \n  ")).toBe("");
	});

	// A page with ink but no words: the managed 8B answered ten of twelve drawings (2026-12-30) with the
	// lines the Actions prompt gives as its example, and four of them became tasks nobody wrote.
	it("drops an answer that is only the Actions prompt's own example", () => {
		const whole = "— first note\nX buy milk\n— second note\n• call Anna\n- [ ] water plants\n- [x] pack bags";
		expect(ACTIONS_TRANSCRIPTION_PROMPT).toContain(whole);
		expect(sanitizeTranscript(whole)).toBe("");
		expect(sanitizeTranscript("- [ ] water plants\n- [x] pack bags")).toBe("");
		expect(sanitizeTranscript("• call Anna\n\n- [ ] water plants\n- [x] pack bags\n")).toBe("");
	});

	it("keeps a line of the example the user wrote, alone or among lines of their own", () => {
		expect(sanitizeTranscript("X buy milk")).toBe("X buy milk");
		expect(sanitizeTranscript("• call Anna\n• call Ben")).toBe("• call Anna\n• call Ben");
	});
});

/**
 * Text the user typed on the device is not on the page image at all -- the rasterizer draws ink --
 * and it must not go through the model either, being exact already. Where it lands is what these
 * pin: it used to be appended after the model's answer, so a page with handwriting above and below
 * a typed block read back with the block last.
 */
describe("splitAtTypedText", () => {
	function typedOf(parts: ReturnType<typeof splitAtTypedText>): string[] {
		return parts.map((part) => (part.kind === "typed" ? part.text : "<ink>"));
	}

	it("leaves a page with no typed text as one scene, so it stays one request", () => {
		const parts = splitAtTypedText(pageWithInkAndText("", [100]));

		expect(typedOf(parts)).toEqual(["<ink>"]);
		expect(parts[0].kind === "ink" && parts[0].scene.layers[0].strokes).toHaveLength(1);
	});

	// The reported shape (115 Test, 2026-09-05): "END OF PAGE 1" written under the typed block came
	// back in the middle of page 1, because the block was appended after the whole page's answer.
	it("puts a typed block between the ink above it and the ink below it", () => {
		const [line] = baselines("typed line");
		const parts = splitAtTypedText(pageWithInkAndText("typed line", [line - 50, line + 50]));

		expect(typedOf(parts)).toEqual(["<ink>", "typed line", "<ink>"]);
		const above = parts[0].kind === "ink" ? parts[0].scene.layers[0].strokes : [];
		const below = parts[2].kind === "ink" ? parts[2].scene.layers[0].strokes : [];
		expect(above.map((s) => s.id)).toEqual(["s0"]);
		expect(below.map((s) => s.id)).toEqual(["s1"]);
	});

	// One request, and the order the page reads in -- the append this replaces put it the other way.
	it("puts the typed block first when all of the ink is below it", () => {
		const parts = splitAtTypedText(pageWithInkAndText("typed line", [baselines("typed line")[0] + 50]));

		expect(typedOf(parts)).toEqual(["typed line", "<ink>"]);
	});

	// A stroke that spans the typed text -- a box drawn round it, an arrow across it -- goes whole
	// into the slot its *middle* is in. Wrong half, never two half-glyphs. The stroke here starts above
	// the typed line and runs well past it, so an edge would file it above and the middle files it
	// below; that is the difference this pins.
	it("assigns a stroke that spans the typed text by its middle, rather than cutting it", () => {
		const [line] = baselines("typed line");
		const spanning = { layerId: "l", id: "span", timestamp: "1", penType: 0, color: 0, brushSize: 2, points: [{ x: 0, y: line - 20 }, { x: 0, y: line + 200 }] };
		const page = {
			...pageWithText("typed line"),
			layers: [{ id: "l", name: null, strokes: [strokeAt(line - 100, "above"), spanning] }],
		} as unknown as RmPage;

		const parts = splitAtTypedText(page);

		expect(parts.map((part) => (part.kind === "typed" ? part.text : "<ink>"))).toEqual(["<ink>", "typed line", "<ink>"]);
		const above = parts[0].kind === "ink" ? parts[0].scene.layers[0].strokes : [];
		const below = parts[2].kind === "ink" ? parts[2].scene.layers[0].strokes : [];
		expect(above.map((stroke) => stroke.id)).toEqual(["above"]);
		expect(below.map((stroke) => stroke.id)).toEqual(["span"]);
	});

	// Past the cap the page is transcribed whole and its typed text appended -- what every page did
	// before this existed. A page nobody imagined must not quietly cost ten requests.
	it("falls back to one scene and an appended block past the request cap", () => {
		// Seven runs of ink around seven typed lines. The cap is six since a scrolled page became
		// splittable (page 15 of the reference set needs five pieces), so the fixture has to clear that.
		const text = "a\nb\nc\nd\ne\nf\ng";
		const lines = baselines(text);
		const parts = splitAtTypedText(pageWithInkAndText(text, lines.map((y, i) => (i === 0 ? y - 50 : (lines[i - 1] + y) / 2))));

		expect(parts.filter((part) => part.kind === "ink")).toHaveLength(1);
		expect(typedOf(parts)).toEqual(["<ink>", text]);
	});
});

describe("transcribePages over a page in parts", () => {
	// The page carries one status, as `OcrPageResult` and `unitStatus` have always given it. Assembling
	// what did read would mean either a backend emitting note markup or a second status per page, and a
	// failure here is nearly always systemic -- the next part would fail too.
	it("fails the whole page when a part fails, and does not ask for the parts after it", async () => {
		const [line] = baselines("typed line");
		const page = pageWithInkAndText("typed line", [line - 50, line + 50]);
		const run = vi.fn().mockResolvedValue({ kind: "failed" });

		const result = await transcribePages([page], run);

		expect(result.pages).toEqual([{ status: "failed", text: "" }]);
		expect(run).toHaveBeenCalledTimes(1);
	});

	// One tick per page, whatever the page cost in requests -- the bar's total is counted structurally
	// from the document's live pages, and a page that suddenly counts twice strands it short.
	it("ticks the progress bar once for a page it sent twice", async () => {
		const [line] = baselines("typed line");
		const page = pageWithInkAndText("typed line", [line - 50, line + 50]);
		const onPage = vi.fn();

		const result = await transcribePages([page], async () => ({ kind: "ok", text: "ink" }), undefined, onPage);

		expect(onPage).toHaveBeenCalledTimes(1);
		expect(result.pages?.[0].text).toBe("ink\n\ntyped line\n\nink");
	});
});

describe("lineInks", () => {
	const text = (words: string, y: number) => ({ kind: "text" as const, text: words, x: -600, y, size: 24, bold: true });
	const box = (y: number) => ({ kind: "path" as const, lines: [[[-600, y], [-560, y], [-560, y + 40], [-600, y + 40], [-600, y]].map(([x, top]) => ({ x, y: top }))], width: 1, stroke: 0, fill: null });
	const line = (y: number) => stroke([-500, y + 5], [-400, y + 35], [-200, y + 5]);
	/** Two fields, one box in the first and two in the second, all with a line beside them. */
	const fields = (...headings: [string, string]): RmPage => ({
		...pageOf(line(100), line(400), line(500)),
		background: { widthPx: 1404, shapes: [text(headings[0], 60), box(100), text(headings[1], 360), box(400), box(500)] },
	});
	const known = (page: RmPage | null, transcript: string) => lineInks(page, transcript).map((ink) => ink !== null);

	it("gives each line of a field the ink beside its box, passing over headings, blank lines and empty boxes", () => {
		const inks = lineInks(fields("Urgent", "Later"), "## Urgent\n- [ ] one\n\n## Later\n- [x] two\n- [ ]\n☐\nthree");
		expect(inks.map((ink) => ink !== null)).toEqual([false, true, false, false, true, false, false, true]);
		expect(new Set(inks).size).toBe(4);
	});

	it("gives a field none when it was read as more or fewer lines than are written in it, and the other fields theirs", () => {
		expect(known(fields("Urgent", "Later"), "## Urgent\none\n## Later\ntwo three")).toEqual([false, true, false, false]);
		expect(known(fields("Urgent", "Later"), "## Urgent\none\ntoo\n## Later\ntwo\nthree")).toEqual([false, false, false, false, true, true]);
	});

	it("gives none to fields of the same heading, to a page with typed text, and without a page or a template", () => {
		expect(known(fields("Later", "Later"), "## Later\none\n## Later\ntwo\nthree")).not.toContain(true);
		const typed = { ...fields("Urgent", "Later"), text: pageWithInkAndText("typed", [100, 200]).text };
		for (const page of [typed, null, WRITTEN]) expect(known(page, "## Urgent\none")).toEqual([false, false]);
	});
});

describe("pageParts", () => {
	const ACTIONS = { actions: true };
	const headingsOf = (parts: ReturnType<typeof pageParts>) => parts.map((part) => (part.kind === "ink" ? part.heading : "<typed>"));

	it("takes a page apart by the headings its template prints, for a page read for Actions alone", () => {
		expect(headingsOf(pageParts(FIELDS_PAGE, "page", ACTIONS))).toEqual(["Urgent", "Later"]);
		const above = pageOf(stroke([-500, 20], [-300, 20]), ...FIELDS_PAGE.layers[0].strokes);
		expect(headingsOf(pageParts({ ...above, background: FIELDS_PAGE.background }, "page", ACTIONS))).toEqual([undefined, "Urgent", "Later"]);
		for (const parts of [pageParts(FIELDS_PAGE, "page"), pageParts(FIELDS_PAGE, "added-page", ACTIONS), pageParts(FIELDS_PAGE, "note", ACTIONS), pageParts(WRITTEN, "page", ACTIONS)]) expect(headingsOf(parts)).toEqual([undefined]);
	});

	it("reads no field that holds only ticks, and gives them to the lines beside their boxes", () => {
		const text = (words: string, x: number) => ({ kind: "text" as const, text: words, x, y: 540, size: 24, bold: true });
		const written = pageOf(stroke([-540, 580], [-440, 600], [-300, 620]), stroke([-596, 584], [-580, 600], [-564, 616]));
		const page: RmPage = { ...written, background: { ...FORM, shapes: [...FORM.shapes, text("Done", -640), text("Task", -500)] } };
		expect(pageParts(page, "page", ACTIONS)).toMatchObject([{ heading: "Task", boxes: [true] }]);
	});

	it("does not show a reader the print of a PDF, and still finds its headings and boxes", () => {
		const pdf: RmPage = { ...FORM_PAGE, background: { ...FORM, unshown: true } };
		expect(transcriptionPrompt("page", ACTIONS, pdf)).toBe(ACTIONS_TRANSCRIPTION_PROMPT);
		expect(ocrImage(pdf, "page", ACTIONS)).toEqual(ocrImage({ ...pdf, background: { ...FORM, unshown: true, shapes: [] } }, "page", ACTIONS));
		expect(ocrImage(pdf, "page", ACTIONS)).toEqual(encodeGrayscalePng(rasterizePdfInk(WRITTEN)));
		expect(pageParts(pdf, "page", ACTIONS)).toMatchObject([{ boxes: [false] }]);
	});

	it("reads a form of a PDF field by field and larger without Actions too, with the plain prompt", () => {
		const pdf: RmPage = { ...FIELDS_PAGE, background: { ...FIELDS_PAGE.background!, unshown: true } };
		expect(headingsOf(pageParts(pdf, "page"))).toEqual(["Urgent", "Later"]);
		expect(ocrImage(pdf, "page")).toEqual(encodeGrayscalePng(rasterizePdfInk(pdf)));
		expect(transcriptionPrompt("page", {}, pdf)).toBe(transcriptionPrompt("page"));
		expect(headingsOf(pageParts(pdf, "note"))).toEqual([undefined]);
	});

	it("reads a form whole with typed text on it, or with more fields than it may cost images", () => {
		const typed = { ...FIELDS_PAGE, text: pageWithText("typed").text };
		expect(headingsOf(pageParts(typed, "page", ACTIONS))).toEqual(headingsOf(splitAtTypedText(typed)));

		const many = (count: number): RmPage => ({
			...pageWithInkAndText("", Array.from({ length: count }, (_, i) => 60 + 100 * i)),
			text: undefined,
			background: { widthPx: 1404, shapes: Array.from({ length: count }, (_, i) => ({ kind: "text" as const, text: `Field ${i}`, x: -600, y: 30 + 100 * i, size: 20, bold: true })) },
		});
		expect(headingsOf(pageParts(many(12), "page", ACTIONS))).toHaveLength(12);
		expect(headingsOf(pageParts(many(13), "page", ACTIONS))).toEqual([undefined]);
	});
});

describe("partText", () => {
	const field = { heading: "Urgent", printed: ["Urgent", "Later"] };

	it("writes the printed heading over what was read, once, whatever headings the reader copied", () => {
		expect(partText(field, "## Urgent\n- [ ] Rechnung\n**Later**\n- [ ] Urgent")).toBe("## Urgent\n- [ ] Rechnung\n- [ ] Urgent");
	});

	// Seen on a real page: the reader copied the label into the line written beside it, "Date 29.12."
	it("takes the printed label off a line written beside it, and off no line written below it", () => {
		const label = { heading: "Date:", printed: ["Date:"] };
		expect(["Date 29.12.\nDate night", "**Date:** 29.12.", "29.12."].map((answer) => partText({ ...label, beside: true }, answer))).toEqual(["## Date:\n29.12.\nDate night", "## Date:\n29.12.", "## Date:\n29.12."]);
		expect(partText(label, "Date night")).toBe("## Date:\nDate night");
		expect(partText({ ...label, beside: true }, "Dates to set")).toBe("## Date:\nDates to set");
	});

	it("leaves out a field nothing was read in, and any other answer as it is", () => {
		expect([partText(field, ""), partText(field, "Urgent")]).toEqual(["", ""]);
		expect(partText({}, "## Urgent\n\ntext")).toBe("## Urgent\n\ntext");
	});
});

// Gap G22. `LLM_MAX_PARALLELISM` 4 -> 64 passed all 996 tests, because every test that transcribes
// injects its own runner and none of them ever counted what was in flight. Shipped, that is 64
// simultaneous requests to a paid provider on the first sync of a notebook -- a self-inflicted 429
// storm, on a key whose limits nobody here can reason about in advance.
describe("how many requests are in flight at once", () => {
	it("keeps to the conservative read of the vendors' own limits", async () => {
		// The constant and the behaviour, because a constant nothing reads is a number, not a default.
		expect(LLM_MAX_PARALLELISM).toBe(4);

		let inFlight = 0;
		let peak = 0;
		const pages: RmPage[] = Array.from({ length: 20 }, () => ({ formatVersion: 6, layers: [] }));

		await transcribePages(pages, async () => {
			inFlight++;
			peak = Math.max(peak, inFlight);
			await new Promise((resolve) => setTimeout(resolve, 0));
			inFlight--;
			return { kind: "ok", text: "a page" };
		});

		expect(peak).toBe(LLM_MAX_PARALLELISM);
	});

	it("is not Vision's cap, and must not become it", async () => {
		// Vision's 8 governs local subprocesses with no rate limiter on the other end. Overloading one
		// constant for both would couple two unrelated tunings, and the coupling would only show up as
		// somebody else's provider returning 429.
		const { DEFAULT_MAX_PARALLELISM } = await import("./vision-ocr-backend");

		expect(LLM_MAX_PARALLELISM).not.toBe(DEFAULT_MAX_PARALLELISM);
	});
});

/**
 * The two helpers that turn a failed request into a sentence. They moved here from the
 * OpenAI-compatible backend when the Anthropic one gained the same three-cause chain (#116): both
 * report refusals now, and a second copy of a rule about response shapes is a rule that drifts.
 */
describe("refusalDetail", () => {
	const errorBody = (body: unknown): Response => ({ json: async () => body }) as unknown as Response;

	it("reads OpenAI's nested error message, which LM Studio and Ollama follow", async () => {
		expect(await refusalDetail(errorBody({ error: { message: "No models loaded" } }))).toBe(": No models loaded");
	});

	it("reads a bare string error, which is also in the wild", async () => {
		expect(await refusalDetail(errorBody({ error: "unauthorized" }))).toBe(": unauthorized");
	});

	/** The status speaks alone rather than putting a stringified object into a note. */
	it("says nothing for a body it does not recognise", async () => {
		expect(await refusalDetail(errorBody({ detail: "nope" }))).toBe("");
	});

	it("says nothing when the body is not JSON at all", async () => {
		const html = { json: async () => { throw new Error("<html>"); } } as unknown as Response;

		expect(await refusalDetail(html)).toBe("");
	});
});

describe("isUnreachable", () => {
	/**
	 * Matched on the text because Electron's fetch exposes no stable typed error, and deliberately
	 * loose in the harmless direction: a false positive says "is it running?" about a server that is,
	 * which costs a wrong hint. A false negative restores the silence this exists to end.
	 */
	it("recognises the ways a dead address announces itself", () => {
		for (const message of ["connect ECONNREFUSED 127.0.0.1:11434", "fetch failed", "socket hang up", "getaddrinfo ENOTFOUND box.local"]) {
			expect(isUnreachable(new Error(message)), message).toBe(true);
		}
	});

	/** What `requestUrl` throws inside Obsidian: Chromium's net error names, not Node's. */
	it("recognises Electron's net errors", () => {
		for (const message of [
			"net::ERR_CONNECTION_REFUSED",
			"net::ERR_CONNECTION_RESET",
			"net::ERR_CONNECTION_CLOSED",
			"net::ERR_CONNECTION_FAILED",
			"net::ERR_CONNECTION_TIMED_OUT",
			"net::ERR_NAME_NOT_RESOLVED",
			"net::ERR_ADDRESS_UNREACHABLE",
			"net::ERR_INTERNET_DISCONNECTED",
			"net::ERR_TIMED_OUT",
			"net::ERR_DNS_TIMED_OUT",
			"net::ERR_PROXY_CONNECTION_FAILED",
		]) {
			expect(isUnreachable(new Error(message)), message).toBe(true);
		}
	});

	it("does not call every net error unreachable", () => {
		expect(isUnreachable(new Error("net::ERR_CERT_AUTHORITY_INVALID"))).toBe(false);
	});

	it("does not call a server that answered badly unreachable", () => {
		expect(isUnreachable(new Error("Unexpected token < in JSON"))).toBe(false);
	});

	it("handles something thrown that is not an Error at all", () => {
		expect(isUnreachable("ECONNRESET")).toBe(true);
		expect(isUnreachable({ nope: true })).toBe(false);
	});
});

/**
 * A scrolled page is one very tall image, and every backend shrinks an image before reading it -- so
 * the writing arrives at a fraction of its legible size. Measured on the reference set's scrolled
 * page, cutting it at its blank bands: GPT-4o 50.17 % -> 4.32 %, Claude 11.30 % -> 8.31 %, Gemini
 * 3.65 % -> 1.33 %, the local model 4.32 % -> 1.00 %. Every backend improved and none regressed.
 */
describe("splitTallInk", () => {
	/** A stroke `height` tall at `y`, `width` wide -- enough for a function that reads x and y only. */
	function block(y: number, id: string, width = 800, height = 40): RmStroke {
		return { layerId: "l", id, timestamp: "1", penType: 0, color: 0, brushSize: 2, points: [{ x: 0, y }, { x: width, y: y + height }] } as unknown as RmStroke;
	}
	function pageOf(strokes: RmStroke[]): RmPage {
		return { formatVersion: 6, layers: [{ id: "l", name: null, strokes }] } as unknown as RmPage;
	}

	// The bracket is measured: the widest ordinary reference page reaches 2.08x its own width and the
	// scrolled one reaches 8.77x, so a gate at 3x has 44 % of clearance on one side and 192 % on the other.
	it("leaves an ordinary page exactly as it was, frame and all", () => {
		const page = pageOf([block(0, "a"), block(600, "b")]);

		const pieces = splitTallInk(page);

		expect(pieces).toEqual([page]);
		// Non-negotiable: `vision-ocr-backend.ts` normalises Vision's observation boxes against this
		// frame, so a frame that moved by a padding would make every cluster read as uncovered and
		// silently re-OCR the page cluster by cluster.
		expect(inkBounds(pieces[0])).toEqual(inkBounds(page));
	});

	it("cuts a tall page where no ink is, and divides no stroke", () => {
		const strokes = [block(0, "a"), block(1000, "b"), block(2000, "c"), block(3000, "d")];

		const pieces = splitTallInk(pageOf(strokes));

		expect(pieces.length).toBeGreaterThan(1);
		const ids = pieces.flatMap((piece) => piece.layers.flatMap((layer) => layer.strokes.map((s) => s.id)));
		// Every stroke, once, whole. A cut through the raster would hand the model two half-glyphs,
		// which is worse than the tall image it was meant to fix.
		expect(ids.sort()).toEqual(["a", "b", "c", "d"]);
	});

	// Cutting at every blank band would send one request per line: more expensive and no better read.
	it("puts neighbours back together while the piece stays a readable shape", () => {
		const tight = splitTallInk(pageOf([block(0, "a"), block(300, "b"), block(3000, "c"), block(3300, "d")]));

		expect(tight).toHaveLength(2);
		expect(tight[0].layers[0].strokes.map((s) => s.id)).toEqual(["a", "b"]);
	});

	it("returns the page itself when the cuts would produce only one piece", () => {
		const page = pageOf([block(0, "a"), block(120, "b"), block(240, "c")]);

		expect(splitTallInk(page)).toEqual([page]);
	});

	// A long stroke drawn early must not let a later one look isolated: the gap is measured from the
	// lowest ink so far, not from the previous stroke's own top.
	it("measures the gap from the lowest ink so far, not from the last stroke", () => {
		const pieces = splitTallInk(pageOf([block(0, "long", 800, 2600), block(500, "inside"), block(3000, "after")]));

		expect(pieces[0].layers[0].strokes.map((s) => s.id)).toEqual(["long", "inside"]);
	});
});

describe("splitTallInk on the pages that have no shape to judge", () => {
	function pageOf(strokes: RmStroke[]): RmPage {
		return { formatVersion: 6, layers: [{ id: "l", name: null, strokes }] } as unknown as RmPage;
	}
	function block(y: number, id: string): RmStroke {
		return { layerId: "l", id, timestamp: "1", penType: 0, color: 0, brushSize: 2, points: [{ x: 0, y }, { x: 800, y: y + 40 }] } as unknown as RmStroke;
	}

	// A typed-only page, or one whose layers are empty. There is no frame to measure, so there is
	// nothing to cut and nothing to decide.
	it("leaves a page with no ink on it alone", () => {
		const page = pageOf([]);

		expect(splitTallInk(page)).toEqual([page]);
	});

	// The cap is about cost, not about shape: a page nobody imagined must not quietly become twenty
	// requests. Read whole is exactly what it did before any of this, so it is never a regression --
	// only a page that was going to read badly reads badly still.
	it("sends a page needing more pieces than the cap allows as one image", () => {
		const strokes = Array.from({ length: 7 }, (_, i) => block(i * 3000, `b${i}`));

		expect(splitTallInk(pageOf(strokes)).length).toBeGreaterThan(6);
		expect(splitAtTypedText(pageOf(strokes))).toHaveLength(1);
	});
});

/**
 * Whether a tall page is cut is a property of the model that will read it, not of the page. Measured
 * on the reference set's scrolled page: GPT-4o 39.53 % -> 3.99 % and Qwen2.5-VL-7B 4.32 % -> 1.00 %,
 * against Qwen3-VL-2B 1.00 % -> 10.63 % the other way.
 */
describe("splitAtTypedText, for a model that reads a tall image natively", () => {
	function tallPage(): RmPage {
		const strokes = [0, 1000, 2000, 3000].map((y, i) => ({
			layerId: "l", id: `b${i}`, timestamp: "1", penType: 0, color: 0, brushSize: 2,
			points: [{ x: 0, y }, { x: 800, y: y + 40 }],
		}));
		return { formatVersion: 6, layers: [{ id: "l", name: null, strokes }] } as unknown as RmPage;
	}

	it("cuts by default, which is what every cloud backend and the two larger shipped models want", () => {
		expect(splitAtTypedText(tallPage()).length).toBeGreaterThan(1);
	});

	it("sends the page whole when the model says not to cut it", () => {
		const parts = splitAtTypedText(tallPage(), { splitTall: false });

		expect(parts).toHaveLength(1);
		expect(parts[0].kind === "ink" && parts[0].scene.layers[0].strokes).toHaveLength(4);
	});
	// The typed-text split and the tall-page split compose: a page with writing above and below a typed
	// block is cut on both axes, unless the model says not to cut for height.
	it("still splits at the typed text when it is not splitting for height", () => {
		const [line] = baselines("typed line");
		const page = pageWithInkAndText("typed line", [line - 3000, line + 3000]);

		const parts = splitAtTypedText(page, { splitTall: false });

		expect(parts.map((part) => part.kind)).toEqual(["ink", "typed", "ink"]);
	});
});
