// What a PDF page prints, as the shapes of a page background: its headings, and its lines and boxes.
//
// The words come from pdf.js's text content, the lines from its operator list. The list is not a
// documented interface: what is read here is the one of 5.3.34, which Obsidian 1.15 ships. So a list that
// looks different costs the lines alone (`PagePrint.unread`), never the page.

import type { TemplatePoint, TemplateShape } from "./page-template";

/** What one page prints, in PDF points from the top left corner of the page as it is shown. */
export interface PagePrint {
	widthPt: number;
	heightPt: number;
	shapes: TemplateShape[];
	/** The page is a picture, as a scan is: images cover half of it or more, and no text is visible on it. */
	picture: boolean;
	/** Why its lines and boxes could not be read; the shapes then hold the words alone. */
	unread?: unknown;
}

/** The part of a pdf.js page this module reads. */
export interface PrintedPdfPage {
	getViewport?(options: { scale: number }): { width: number; height: number; transform: number[] };
	getOperatorList?(options: { annotationMode: number }): Promise<{ fnArray: number[]; argsArray: unknown[] }>;
	getTextContent(): Promise<{ items?: unknown[] } | null>;
	commonObjs?: { has(id: string): boolean; get(id: string): unknown };
}

/** pdf.js's operator numbers by name (`pdfjsLib.OPS`). */
export type PdfOps = Readonly<Record<string, number>>;

type Matrix = readonly number[];

/** `inner` first, then `outer`. */
const combined = (outer: Matrix, inner: Matrix): Matrix => [
	outer[0] * inner[0] + outer[2] * inner[1],
	outer[1] * inner[0] + outer[3] * inner[1],
	outer[0] * inner[2] + outer[2] * inner[3],
	outer[1] * inner[2] + outer[3] * inner[3],
	outer[0] * inner[4] + outer[2] * inner[5] + outer[4],
	outer[1] * inner[4] + outer[3] * inner[5] + outer[5],
];
const placed = (matrix: Matrix, x: number, y: number): TemplatePoint => ({ x: matrix[0] * x + matrix[2] * y + matrix[4], y: matrix[1] * x + matrix[3] * y + matrix[5] });

/** How many straight pieces stand for a curve: enough for the box around a round checkbox. */
const CURVE_PIECES = 6;

function curve(from: TemplatePoint, a: TemplatePoint, b: TemplatePoint, to: TemplatePoint): TemplatePoint[] {
	return Array.from({ length: CURVE_PIECES }, (_, i) => {
		const t = (i + 1) / CURVE_PIECES;
		const at = (axis: "x" | "y") => (1 - t) ** 3 * from[axis] + 3 * (1 - t) ** 2 * t * a[axis] + 3 * (1 - t) * t ** 2 * b[axis] + t ** 3 * to[axis];
		return { x: at("x"), y: at("y") };
	});
}

/**
 * A path's lines. It is a row of numbers: 0 moves, 1 draws a line, 2 a curve, and `close` closes the line.
 * That is 3 in Obsidian 1.15; a later pdf.js has 3 for a curve with one handle and closes with 4.
 */
function pathLines(data: ArrayLike<number>, matrix: Matrix, close: 3 | 4): TemplatePoint[][] {
	const lines: TemplatePoint[][] = [];
	let at = 0;
	const point = (): TemplatePoint => {
		if (at + 2 > data.length) throw new Error("a path ends too early");
		at += 2;
		return placed(matrix, data[at - 2], data[at - 1]);
	};
	while (at < data.length) {
		const step = data[at++];
		if (step === 0) {
			lines.push([point()]);
			continue;
		}
		const line = lines[lines.length - 1];
		if (line === undefined) throw new Error("a path starts without a point");
		const from = line[line.length - 1];
		if (step === 1) line.push(point());
		else if (step === 2) line.push(...curve(from, point(), point(), point()));
		else if (step === close) line.push(line[0]);
		else if (step === 3) {
			const [handle, to] = [point(), point()];
			line.push(...curve(from, handle, handle, to));
		} else throw new Error(`a path holds the unknown step ${step}`);
	}
	return lines;
}

function anyPathLines(data: ArrayLike<number>, matrix: Matrix): TemplatePoint[][] {
	try {
		return pathLines(data, matrix, 3);
	} catch {
		return pathLines(data, matrix, 4);
	}
}

/** What the operator list says about a page. */
interface Drawn {
	lines: TemplateShape[];
	/** How much of the page its images cover together, in square points. */
	imageArea: number;
	/** Whether any of its text is visible: a scan with a text layer has it drawn invisibly. */
	textVisible: boolean;
	/**
	 * Letters drawn alone in white or not at all, with which LaTeX keeps the height of a line; and the words
	 * before each with it, without spaces, as pdf.js hands both over in one piece ("Scheduleg").
	 */
	hidden: ReadonlySet<string>;
	endings: readonly string[];
}

/** Text rendering modes that leave no mark on the page. */
const INVISIBLE: readonly number[] = [3, 7];
const unspaced = (text: string): string => text.replace(/\s/gu, "");
const isWhite = (colour: unknown): boolean => typeof colour === "string" && /^#f[a-f]f[a-f]f[a-f]$/iu.test(colour);

function drawnBy(list: { fnArray: number[]; argsArray: unknown[] }, ops: PdfOps, view: Matrix): Drawn {
	const lines: TemplateShape[] = [];
	const hidden = new Set<string>();
	const endings: string[] = [];
	let words = "";
	const images = [ops.paintImageXObject, ops.paintInlineImageXObject, ops.paintImageMaskXObject];
	let [imageArea, textVisible] = [0, false];
	let state = { matrix: view, white: false, mode: 0 };
	const outer: (typeof state)[] = [];
	const leave = () => (state = outer.pop() ?? state);

	list.fnArray.forEach((op, i) => {
		const args = (list.argsArray[i] ?? []) as unknown[];
		if (op === ops.save) outer.push(state);
		else if (op === ops.restore || op === ops.paintFormXObjectEnd) leave();
		else if (op === ops.transform) state = { ...state, matrix: combined(state.matrix, args as number[]) };
		else if (op === ops.paintFormXObjectBegin) {
			outer.push(state);
			if (args[0]) state = { ...state, matrix: combined(state.matrix, args[0] as number[]) };
		} else if (op === ops.setFillRGBColor) state = { ...state, white: isWhite(args[0]) };
		else if (op === ops.setTextRenderingMode) state = { ...state, mode: args[0] as number };
		else if (op === ops.showText) {
			const shown = unspaced((args[0] as unknown[]).map((glyph) => (glyph as { unicode?: string } | null)?.unicode ?? "").join(""));
			const invisible = INVISIBLE.includes(state.mode);
			if (shown !== "" && !invisible) textVisible = true;
			if (/^\p{L}$/u.test(shown) && (invisible || state.white)) {
				hidden.add(shown);
				if (words !== "") endings.push(words + shown);
			} else words = shown;
		} else if (images.includes(op)) imageArea += Math.abs(state.matrix[0] * state.matrix[3] - state.matrix[1] * state.matrix[2]);
		else if (op === ops.constructPath) {
			// A path that is not painted only cuts off what is drawn after it.
			if (args[0] === ops.endPath) return;
			const data = (args[1] as unknown[] | undefined)?.[0] as ArrayLike<number> | null | undefined;
			if (typeof args[0] !== "number" || (data && typeof data.length !== "number")) throw new Error("a path has an unknown form");
			if (data) lines.push({ kind: "path", lines: anyPathLines(data, state.matrix), width: 1, stroke: 0, fill: null });
		}
	});
	return { lines, imageArea, textVisible, hidden, endings };
}

/** A piece of a line of text, as pdf.js hands it over, placed on the page as it is shown. */
interface TextPiece {
	text: string;
	x: number;
	y: number;
	size: number;
	width: number;
	font: string;
}

function textPieces(items: readonly unknown[], view: Matrix, nameOf: (font: string) => string): TextPiece[] {
	return items.flatMap((entry) => {
		const { str, transform, width, fontName } = entry as { str?: string; transform?: number[]; width?: number; fontName?: string };
		if (typeof str !== "string" || str.trim() === "" || transform === undefined || transform.length < 6) return [];
		const [a, b, c, d, x, y] = combined(view, transform);
		// Text that runs up or down the page is no heading.
		if (Math.abs(b) > 0.01 * Math.hypot(a, b)) return [];
		return [{ text: closedUp(str), x, y, size: Math.hypot(c, d) || 1, width: width ?? 0, font: nameOf(fontName ?? "") }];
	});
}

/** Letters set apart come back with a space after each: "T O P   3" is "TOP 3", "J A N 2 7" is "JAN 27". */
function closedUp(text: string): string {
	if (!/^(?:\S ){2,}\S(?:\s|$)/u.test(text)) return text;
	const words = text.split(/\s{2,}/u).map(unspaced).join(" ");
	return words.replace(/(?<=\p{L})(?=\p{N})|(?<=\p{N})(?=\p{L})/gu, " ");
}

/** Boxes to tick that are printed as letters: as themselves, or as glyph 3 of LaTeX's symbol font. */
const BOX_LETTER = /^[□☐❏❑]$/u;
const isBoxLetter = (letter: string, font: string): boolean => BOX_LETTER.test(letter) || (font.includes("MSAM") && letter === "\u0003");

/** The gap that parts two texts side by side, and the one that parts two words, in letter sizes. */
const TEXT_GAP = 0.9;
const WORD_GAP = 0.15;
/** The gap between two words whose letters are set apart. */
const SPACED_WORD_GAP = 0.45;

/** Whether `next` goes on with the text of `piece`: on its line, in its size, right after it. */
function goesOn(piece: TextPiece, { x, y, size }: TextPiece): boolean {
	const gap = x - (piece.x + piece.width);
	return Math.abs(piece.y - y) < 0.2 * size && Math.abs(piece.size - size) < 0.2 * size && gap > -0.2 * size && gap < TEXT_GAP * size;
}

/** LaTeX's font of circles: the dots of a grid, which come back as letters. */
const DOT_FONT = /LCIRCLE/iu;

/** The page's words, each text of a line as one shape, and the boxes that are printed as letters. */
function printedText(pieces: readonly TextPiece[], { hidden, endings }: Drawn): TemplateShape[] {
	const seen = (text: string): string => (endings.includes(unspaced(text)) ? text.trim().replace(/\s*\S$/u, "") : text);
	const texts: TextPiece[] = [];
	const boxes: TextPiece[] = [];
	let before = "";
	for (const piece of pieces) {
		const letter = piece.text.trim();
		const last = texts[texts.length - 1];
		if (isBoxLetter(letter, piece.font)) boxes.push(piece);
		else if (hidden.has(letter) || DOT_FONT.test(piece.font)) continue;
		else if (last === undefined || !goesOn(last, piece)) texts.push({ ...piece, text: seen(piece.text) });
		else {
			const spaced = letter.length === 1 && before.length === 1;
			const gap = piece.x - (last.x + last.width);
			last.text += `${gap > (spaced ? SPACED_WORD_GAP : WORD_GAP) * piece.size ? " " : ""}${seen(piece.text)}`;
			last.width = piece.x + piece.width - last.x;
		}
		before = letter;
	}

	return [
		...texts.map(({ text, x, y, size, font }): TemplateShape => ({ kind: "text", text: text.trim(), x, y, size, bold: /bold|black/iu.test(font) })),
		...boxes.map(({ x, y, size }): TemplateShape => {
			const [left, side] = [x + 0.06 * size, 0.66 * size];
			const corners = [[0, 0], [0, 1], [1, 1], [1, 0], [0, 0]].map(([right, up]) => ({ x: left + right * side, y: y - up * side }));
			return { kind: "path", lines: [corners], width: 1, stroke: 0, fill: null };
		}),
	];
}

/** Images that cover this share of a page or more make it a picture. */
const PICTURE = 0.5;
/** pdf.js's `AnnotationMode.DISABLE`: links and form fields are not part of the print. */
const NO_ANNOTATIONS = 0;

/** Reads what a page prints. Throws only when pdf.js cannot open the page at all. */
export async function readPagePrint(page: PrintedPdfPage, ops: PdfOps | undefined): Promise<PagePrint> {
	if (page.getViewport === undefined) throw new Error("this pdf.js has no page viewport");
	const { width, height, transform: view } = page.getViewport({ scale: 1 });
	let drawn: Drawn = { lines: [], imageArea: 0, textVisible: true, hidden: new Set(), endings: [] };
	let failure: { unread: unknown } | null = null;
	try {
		if (page.getOperatorList === undefined || ops === undefined) throw new Error("this pdf.js has no operator list");
		drawn = drawnBy(await page.getOperatorList({ annotationMode: NO_ANNOTATIONS }), ops, view);
	} catch (error) {
		failure = { unread: error };
	}

	const nameOf = (font: string): string => (page.commonObjs?.has(font) === true ? ((page.commonObjs.get(font) as { name?: string } | null)?.name ?? "") : "");
	const text = drawn.textVisible ? printedText(textPieces((await page.getTextContent())?.items ?? [], view, nameOf), drawn) : [];
	return { widthPt: width, heightPt: height, shapes: [...drawn.lines, ...text], picture: !drawn.textVisible && drawn.imageArea >= PICTURE * width * height, ...failure };
}
