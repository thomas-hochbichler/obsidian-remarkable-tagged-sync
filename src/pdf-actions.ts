// Which pages of a PDF are read for Actions, and what of them a reader is shown.
//
// A planner, a form or a lined page is for writing on, so all its handwriting is read, and its printed
// headings and boxes count as those of a notebook template do. A page of a book or an article is for
// reading: there a bullet in the margin is a task only when the user says so (`books`). See
// `docs/specs/actions-from-signs.md`.

import { startsWithSign, type SignRow } from "./actions";
import { findInkMarks } from "./ink-marks";
import { type DeviceCanvas, isHighlighterOrShader, pageFrame } from "./pdf-renderer";
import { bodyLineSpacing, FALLBACK_LINE_HEIGHT_PT, type PdfPageText, type PdfTextDocument } from "./pdf-text";
import type { PagePrint } from "./pdf-print";
import type { TemplatePoint } from "./page-template";
import type { PageBackground, RmPage } from "./rm-parser";

/** A page with ink on it that may be read for Actions. */
export interface PdfInkPage {
	readonly scene: RmPage;
	/** Where its printed page is in the PDF. */
	readonly sourceIndex: number;
	/** A page added on the tablet: a sheet of the user's own, with no printed page. */
	readonly appended: boolean;
}

/** A page as it is read for Actions. */
export interface PdfActionsPage {
	readonly scene: RmPage;
	/** A page of a book, whose notes in the margin run over several rows (`joinRows`). */
	readonly book: boolean;
}

/** `closed` is a page of a book that is not read, as the user did not ask for books; `empty` one with no words written on it. */
export type PdfActionsAnswer = PdfActionsPage | "closed" | "empty";

/** Running text: this many printed lines, one closely below the other, each of this many words. */
const RUN_LINES = 4;
const RUN_WORDS = 5;
/** How far below a line the next one of its paragraph stands at most, in line heights. */
const RUN_STEP = 2.2;

/**
 * Whether a page prints running text, as a book does and a form does not. Measured on 2026-12-30: no page
 * for writing of ten planners does, and almost every page of the papers and books at hand.
 */
export function printsRunningText({ lines }: Pick<PdfPageText, "lines">): boolean {
	const long = lines.filter(({ text }) => (text.match(/\p{L}{2,}/gu) ?? []).length >= RUN_WORDS).sort((a, b) => b.y - a.y);
	// The longest run that ends at each line, from the top.
	const runs: number[] = [];
	for (const [at, line] of long.entries()) {
		const above = runs.slice(0, at).filter((_, i) => {
			const step = long[i].y - line.y;
			return step > 0 && step < RUN_STEP * long[i].height && long[i].x < line.x + line.width && line.x < long[i].x + long[i].width;
		});
		runs.push(1 + Math.max(0, ...above));
	}
	return runs.some((run) => run >= RUN_LINES);
}

/** How many pages are looked at to tell whether a PDF is a book. */
const SAMPLE = 20;

/** Whether at least half of a PDF's pages print running text: then its other pages belong to a book too, as a page of pictures does. */
async function isBook(text: PdfTextDocument): Promise<boolean> {
	const count = Math.min(SAMPLE, text.pageCount);
	let running = 0;
	for (let i = 0; i < count; i++) {
		const page = await text.page(count === 1 ? 0 : Math.round((i * (text.pageCount - 1)) / (count - 1)));
		if (page !== null && printsRunningText(page)) running++;
	}
	return running >= count / 2;
}

/** The words a page prints, as lines in the way of `PdfPageText`. How wide a line is, is a guess from its letters. */
function printedLines({ heightPt, shapes }: PagePrint): PdfPageText["lines"] {
	return shapes.flatMap((shape) => (shape.kind === "text" ? [{ text: shape.text, x: shape.x, y: heightPt - shape.y, width: shape.text.length * shape.size * 0.5, height: shape.size }] : []));
}

/** The print of a page in the frame its ink is in, for the plugin alone (`PageBackground.unshown`). */
function printedBackground({ widthPt, shapes }: PagePrint, { pxToPt }: DeviceCanvas): PageBackground {
	const widthPx = widthPt / pxToPt;
	const placed = ({ x, y }: TemplatePoint): TemplatePoint => ({ x: x / pxToPt - widthPx / 2, y: y / pxToPt });
	return {
		widthPx,
		unshown: true,
		shapes: shapes.map((shape) => (shape.kind === "text" ? { ...shape, ...placed(shape), size: shape.size / pxToPt } : { ...shape, lines: shape.lines.map((line) => line.map(placed)) })),
	};
}

/** The page with only its handwriting: without the highlighter and the pen's marks on printed words. */
function handwritingOf(scene: RmPage, page: PdfPageText | null, device: DeviceCanvas): RmPage {
	const ink = scene.layers.flatMap((layer) => layer.strokes).filter((stroke) => !isHighlighterOrShader(stroke.penType));
	const written = new Set(page === null ? ink : findInkMarks(ink, page, pageFrame(page.width, page.height, device), bodyLineSpacing(page.lines) ?? FALLBACK_LINE_HEIGHT_PT).strokes);
	return { ...scene, layers: scene.layers.map((layer) => ({ ...layer, strokes: layer.strokes.filter((stroke) => written.has(stroke)) })) };
}

const hasStrokes = ({ layers }: RmPage): boolean => layers.some((layer) => layer.strokes.length > 0);

/** What the pages of one PDF are told apart by. */
export interface PdfActionsSource {
	/** The PDF as pdf.js reads it; null when it cannot. */
	readonly text: PdfTextDocument | null;
	readonly epub: boolean;
	/** The option *Actions in books and articles*. */
	readonly books: boolean;
	readonly device: DeviceCanvas;
}

/**
 * Says for each written page of one PDF how it is read for Actions. `onUnread` hears why the lines and
 * boxes a page prints could not be read; the page is then read with its printed words alone.
 */
export function pdfActionsReader({ text, epub, books, device }: PdfActionsSource): (page: PdfInkPage, onUnread?: (error: unknown) => void) => Promise<PdfActionsAnswer> {
	let book: Promise<boolean> | null = null;

	const formPrint = async (sourceIndex: number, page: PdfPageText | null): Promise<PagePrint | null> => {
		if (epub || text === null || (page !== null && printsRunningText(page)) || (await (book ??= isBook(text)))) return null;
		const print = await text.print(sourceIndex);
		// A page stored turned has no lines of its own (`PdfTextDocument.page`), but its print is as shown.
		return print === null || print.picture || (page === null && printsRunningText({ lines: printedLines(print) })) ? null : print;
	};

	return async ({ scene, sourceIndex, appended }, onUnread) => {
		if (appended) return hasStrokes(scene) ? { scene, book: false } : "empty";
		const page = (await text?.page(sourceIndex)) ?? null;
		const print = await formPrint(sourceIndex, page);
		if (print !== null) {
			if (print.unread !== undefined) onUnread?.(print.unread);
			const written = handwritingOf(scene, null, device);
			return hasStrokes(written) ? { scene: { ...written, background: printedBackground(print, device) }, book: false } : "empty";
		}
		if (!books) return "closed";
		const written = handwritingOf(scene, page, device);
		// Its print says nothing about a note in the margin, but the ink is shown larger as on a form (`rasterizePdfInk`).
		return hasStrokes(written) ? { scene: { ...written, background: { widthPx: device.widthPx, shapes: [], unshown: true } }, book: true } : "empty";
	};
}

/** A box as the model writes it, whether or not the sign table holds it. */
const WRITTEN_BOX = /^\s*- \[.?\]/u;

/**
 * A page of a book as its notes were meant: a row without a sign goes on from the task above it, as a margin
 * is too narrow for a line. A blank line or a heading ends the note.
 */
export function joinRows(text: string, table: readonly SignRow[]): string {
	const signed = (row: string): boolean => startsWithSign(table, row) || WRITTEN_BOX.test(row);
	const rows: string[] = [];
	for (const row of text.split("\n")) {
		const above = rows[rows.length - 1];
		if (above !== undefined && signed(above) && row.trim() !== "" && !signed(row) && !/^#{1,6} /u.test(row)) rows[rows.length - 1] = `${above.trimEnd()} ${row.trim()}`;
		else rows.push(row);
	}
	return rows.join("\n");
}
