import { describe, expect, it } from "vitest";
import { pageOf, stroke } from "../tests/support/crossed-dot-page";
import { DEFAULT_SIGN_TABLE } from "./actions";
import { printedHeadings } from "./form-fields";
import { writtenBoxes } from "./form-boxes";
import { pageParts } from "./llm-transcript";
import { ocrImage } from "./ocr-backend";
import { rasterizePdfInk } from "./page-rasterizer";
import { formPrints, joinRows, pdfActionsReader, printsRunningText } from "./pdf-actions";
import type { PagePrint } from "./pdf-print";
import { RM_1_2 } from "./pdf-renderer";
import type { PdfPageText, PdfTextDocument } from "./pdf-text";
import { encodeGrayscalePng } from "./png-encoder";
import type { RmPage, RmStroke } from "./rm-parser";

const line = (text: string, x: number, y: number, width = 400) => ({ text, x, y, width, height: 10 });
const words = (count: number) => Array(count).fill("word").join(" ");
const text = (...lines: PdfPageText["lines"]): PdfPageText => ({ label: "1", width: 600, height: 800, lines });
const PARAGRAPH = text(...[0, 1, 2, 3].map((i) => line(words(9), 100, 700 - 12 * i)));
const FORM = text(line("Tasks", 50, 750, 40), line("Notes", 50, 300, 40));

/** Prints the heading "Tasks" and one box below it, at the left of a page of 600 by 800 points. */
const PRINT: PagePrint = {
	widthPt: 600,
	heightPt: 800,
	picture: false,
	shapes: [
		{ kind: "text", text: "Tasks", x: 50, y: 50, size: 12, bold: true },
		{ kind: "path", width: 1, stroke: 0, fill: null, lines: [[[50, 90], [62, 90], [62, 102], [50, 102], [50, 90]].map(([x, y]) => ({ x, y }))] },
	],
};

/** The scene's place of a point of that page. */
const at = (x: number, y: number): [number, number] => [(x - 300) / RM_1_2.pxToPt, y / RM_1_2.pxToPt];
const written = (from: [number, number], to: [number, number]): RmStroke => stroke(at(...from), at((from[0] + to[0]) / 2, from[1] + 4), at(...to));
/** Written beside the box, in the left half of the page. */
const LINE = written([70, 96], [160, 98]);
/** Written in the margin right of the text. */
const NOTE = written([530, 200], [580, 204]);

function pdf(pages: (PdfPageText | null)[], print: PagePrint | null = PRINT): PdfTextDocument & { printed: number[] } {
	const printed: number[] = [];
	return { printed, pageCount: pages.length, page: async (i) => pages[i] ?? null, headings: async () => [], print: async (i) => (printed.push(i), print) };
}
const ask = (document: PdfTextDocument | null, scene: RmPage, options: { sourceIndex?: number; appended?: boolean; books?: boolean; epub?: boolean } = {}) =>
	pdfActionsReader({ text: document, forms: formPrints(document, options.epub ?? false), books: options.books ?? false, device: RM_1_2 })({ scene, sourceIndex: options.sourceIndex ?? 0, appended: options.appended ?? false });

describe("printsRunningText", () => {
	it("is true for four long lines closely below each other, in one column or in two", () => {
		expect(printsRunningText(PARAGRAPH)).toBe(true);
		const columns = [0, 1, 2, 3].flatMap((i) => [line(words(6), 50, 700 - 12 * i, 240), line(words(6), 310, 706 - 12 * i, 240)]);
		expect(printsRunningText(text(...columns))).toBe(true);
	});

	it("is true for Chinese and Japanese, which are written without spaces, and false for a planner in them", () => {
		const lines = (...texts: string[]) => text(...texts.map((each, i) => line(each, 100, 700 - 12 * i)));
		expect(printsRunningText(lines("机器学习是人工智能的一个分支,它使", "计算机能够从数据中学习。这种方法", "在过去的十年中取得了很大的进展,", "并且已经应用于许多不同的领域。"))).toBe(true);
		expect(printsRunningText(lines("これは日本語で書かれた長い一行の", "文章であり、本のページのように続", "きます。読む人は余白にメモを書き", "込むことができ、それは残ります。"))).toBe(true);
		expect(printsRunningText(lines("今日", "优先事项", "待办事项", "笔记"))).toBe(false);
	});

	it("is false for a planner, three lines of advice, a schedule, and long lines set far apart", () => {
		expect(printsRunningText(FORM)).toBe(false);
		expect(printsRunningText(text(...PARAGRAPH.lines.slice(0, 3)))).toBe(false);
		expect(printsRunningText(text(...Array.from({ length: 12 }, (_, i) => line(i === 4 ? "12:00" : `${i + 8}:00 Meeting`, 50, 700 - 12 * i))))).toBe(false);
		expect(printsRunningText(text(...[0, 1, 2, 3, 4].map((i) => line(words(9), 100, 700 - 60 * i))))).toBe(false);
		// Below each other, but side by side.
		expect(printsRunningText(text(...[0, 1, 2, 3].map((i) => line(words(5), 10 + 140 * i, 700 - 12 * i, 120))))).toBe(false);
	});
});

describe("pdfActionsReader", () => {
	it("reads a page for writing with the headings and boxes it prints, unseen by the reader", async () => {
		const answer = await ask(pdf([FORM]), pageOf(LINE));
		if (typeof answer === "string") throw new Error(answer);
		expect(answer.book).toBe(false);
		expect(answer.scene.background).toMatchObject({ unshown: true, widthPx: 600 / RM_1_2.pxToPt });
		expect(printedHeadings(answer.scene)).toEqual(["Tasks"]);
		expect(writtenBoxes(answer.scene)).toEqual([false]);
	});

	it("reads no page of a book until the user asks for books, and then only the handwriting on it", async () => {
		const underline = stroke(at(100, 104), at(300, 104), at(500, 104));
		const highlighter = { ...stroke(at(100, 110), at(500, 110)), penType: 18 };
		const scene = pageOf(underline, highlighter, NOTE);
		expect(await ask(pdf([PARAGRAPH]), scene)).toBe("closed");
		const answer = await ask(pdf([PARAGRAPH]), scene, { books: true });
		expect(answer).toMatchObject({ book: true, scene: { layers: [{ strokes: [NOTE] }] } });
		expect(await ask(pdf([PARAGRAPH]), pageOf(underline, highlighter), { books: true })).toBe("empty");
	});

	// Live check of 2026-12-30: one short note in a margin, cut close to its ink, was read with a wrong word.
	it("shows the reader the notes of a book page as large as the ink of a form", async () => {
		const answer = await ask(pdf([PARAGRAPH]), pageOf(NOTE), { books: true });
		if (typeof answer === "string") throw new Error(answer);
		expect(ocrImage(answer.scene, "page", { actions: true })).toEqual(encodeGrayscalePng(rasterizePdfInk(pageOf(NOTE))));
		expect(pageParts(answer.scene, "page", { actions: true })).toEqual([{ kind: "ink", scene: answer.scene }]);
	});

	it("takes an EPUB, a scanned page and a page pdf.js cannot read for a book", async () => {
		const asked = [
			ask(pdf([FORM]), pageOf(NOTE), { epub: true }),
			ask(pdf([null], { ...PRINT, shapes: [], picture: true }), pageOf(NOTE)),
			ask(pdf([FORM], null), pageOf(NOTE)),
			ask(null, pageOf(NOTE)),
		];
		expect(await Promise.all(asked)).toEqual(Array(4).fill("closed"));
		expect(await ask(null, pageOf(NOTE), { books: true })).toMatchObject({ book: true, scene: { layers: [{ strokes: [NOTE] }] } });
	});

	// Live check of 2026-12-30: a page stored turned has no lines for the digest, as text up a page is a stamp there.
	it("knows a page of a book that is stored turned by what it prints as shown", async () => {
		const shown = PARAGRAPH.lines.map(({ text: words, x, y }) => ({ kind: "text" as const, text: words, x, y: 800 - y, size: 10, bold: false }));
		expect(await ask(pdf([null], { ...PRINT, shapes: shown }), pageOf(NOTE))).toBe("closed");
		expect(await ask(pdf([null]), pageOf(LINE))).toMatchObject({ book: false });
	});

	it("takes a page of pictures among pages of text for a page of the book, and a page of advice in a planner for one too", async () => {
		const book = pdf([PARAGRAPH, text(line("Figure 1", 50, 750, 40)), PARAGRAPH, PARAGRAPH]);
		expect(await ask(book, pageOf(NOTE), { sourceIndex: 1 })).toBe("closed");
		expect(await ask(book, pageOf(NOTE), { sourceIndex: 1, books: true })).toMatchObject({ book: true });
		expect(book.printed).toEqual([]);
		const planner = pdf([PARAGRAPH, FORM, FORM, FORM]);
		expect(await ask(planner, pageOf(LINE), { sourceIndex: 1 })).toMatchObject({ book: false });
		expect(await ask(planner, pageOf(LINE), { sourceIndex: 0 })).toBe("closed");
	});

	it("looks at twenty pages at most to tell a book, however many it has", async () => {
		const looked = new Set<number>();
		const long = pdf(Array(300).fill(FORM));
		await ask({ ...long, page: (i) => (looked.add(i), long.page(i)) }, pageOf(LINE), { sourceIndex: 150 });
		expect(looked.size).toBeLessThanOrEqual(21);
		expect([...looked]).toEqual(expect.arrayContaining([0, 150, 299]));
	});

	it("reads a page added on the tablet as a page of a notebook, in a book too", async () => {
		const scene = pageOf(LINE);
		expect(await ask(pdf([PARAGRAPH]), scene, { appended: true, sourceIndex: -1 })).toEqual({ scene, book: false });
		expect(await ask(pdf([PARAGRAPH]), pageOf(), { appended: true, sourceIndex: -1 })).toBe("empty");
	});

	it("finds nothing to read on a page for writing that only the highlighter marked", async () => {
		expect(await ask(pdf([FORM]), pageOf({ ...LINE, penType: 5 }))).toBe("empty");
	});
});

describe("joinRows", () => {
	it("joins a row without a sign to the task above it, until a blank line, a heading or the next sign", () => {
		const read = "• Quelle\nprüfen bis\nFreitag\nX erledigt\n— nur eine\nNotiz\n- [ ] Kiste\npacken\n\nohne Zeichen\n## Titel\nund mehr";
		expect(joinRows(read, DEFAULT_SIGN_TABLE)).toBe("• Quelle prüfen bis Freitag\nX erledigt\n— nur eine Notiz\n- [ ] Kiste packen\n\nohne Zeichen\n## Titel\nund mehr");
	});

	it("leaves a note without a sign as it is", () => {
		expect(joinRows("nur ein\nGedanke", DEFAULT_SIGN_TABLE)).toBe("nur ein\nGedanke");
	});
});
