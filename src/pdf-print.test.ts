import { describe, expect, it } from "vitest";
import { type PrintedPdfPage, readPagePrint } from "./pdf-print";
import type { TemplateShape } from "./page-template";

// The numbers of pdf.js 5.3.34, as Obsidian 1.15 has them.
const OPS = {
	save: 10,
	restore: 11,
	setLineWidth: 2,
	transform: 12,
	endPath: 28,
	setTextRenderingMode: 38,
	showText: 44,
	setFillRGBColor: 59,
	paintFormXObjectBegin: 74,
	paintFormXObjectEnd: 75,
	paintImageMaskXObject: 83,
	paintImageXObject: 85,
	paintInlineImageXObject: 86,
	constructPath: 91,
	stroke: 20,
};
type Op = [keyof typeof OPS, ...unknown[]];

const [MOVE, LINE, CURVE, CLOSE] = [0, 1, 2, 3];
const path = (...data: number[]): Op => ["constructPath", OPS.stroke, [new Float32Array(data)], null];
const show = (text: string): Op => ["showText", [...text].map((unicode) => ({ unicode }))];
const square = (x: number, y: number, side: number) => [MOVE, x, y, LINE, x + side, y, LINE, x + side, y + side, LINE, x, y + side, CLOSE];

const item = (str: string, x: number, y: number, size: number, width: number, fontName = "body") => ({ str, transform: [size, 0, 0, size, x, y], width, fontName });
const FONTS: Record<string, string> = { body: "Helvetica", heavy: "Inter-Bold", boxes: "XYZABC+MSAM10", circles: "XYZABC+LCIRCLE10" };

/** A page of 200 by 300 points; y grows upwards in it, as in every PDF. */
function page(ops: Op[], items: unknown[] = [], view = { width: 200, height: 300, transform: [1, 0, 0, -1, 0, 300] }): PrintedPdfPage {
	return {
		getViewport: () => view,
		getOperatorList: () => Promise.resolve({ fnArray: ops.map(([name]) => OPS[name]), argsArray: ops.map(([, ...args]) => (args.length === 0 ? null : args)) }),
		getTextContent: () => Promise.resolve({ items }),
		commonObjs: { has: (id) => id in FONTS || id === "nameless", get: (id) => ({ name: FONTS[id] }) },
	};
}

const linesOf = (shapes: readonly TemplateShape[]) => shapes.flatMap((shape) => (shape.kind === "path" ? shape.lines : [])).map((line) => line.map(({ x, y }) => [Math.round(x), Math.round(y)]));
const textsOf = (shapes: readonly TemplateShape[]) => shapes.flatMap((shape) => (shape.kind === "text" ? [shape.text] : []));

describe("readPagePrint", () => {
	it("gives the lines and boxes from the top left of the page, wherever the page moved or sized them", async () => {
		const print = await readPagePrint(
			page([
				path(MOVE, 10, 290, LINE, 190, 290),
				["save"],
				["transform", 2, 0, 0, 2, 20, 100],
				path(...square(0, 0, 10)),
				["restore"],
				["paintFormXObjectBegin", [1, 0, 0, 1, 50, 50], null],
				path(...square(0, 0, 10)),
				["paintFormXObjectEnd"],
				// One restore too many, a form object that moves nothing, and an empty path, as sloppy PDFs have them.
				["restore"],
				["paintFormXObjectBegin", null, null],
				["setLineWidth", 2],
				["constructPath", OPS.stroke, [null], null],
				path(MOVE, 10, 20, LINE, 190, 20),
				["paintFormXObjectEnd"],
			]),
			OPS,
		);
		expect(linesOf(print.shapes)).toEqual([
			[[10, 10], [190, 10]],
			[[20, 200], [40, 200], [40, 180], [20, 180], [20, 200]],
			[[50, 250], [60, 250], [60, 240], [50, 240], [50, 250]],
			[[10, 280], [190, 280]],
		]);
		expect(print).toMatchObject({ widthPt: 200, heightPt: 300, picture: false });
	});

	it("gives a page that is shown turned as it is shown", async () => {
		// A page turned by 90 degrees, 300 wide and 200 high on the screen.
		const turned = { width: 300, height: 200, transform: [0, 1, 1, 0, 0, 0] };
		const heading = { ...item("Tasks", 50, 20, 10, 25), transform: [0, 10, -10, 0, 50, 20] };
		const print = await readPagePrint(page([path(...square(10, 30, 8)), show("Tasks")], [{ ...heading, transform: [0, 10, 10, 0, 50, 20] }, item("up the side", 10, 10, 10, 40)], turned), OPS);
		expect(linesOf(print.shapes)[0]).toEqual([[30, 10], [30, 18], [38, 18], [38, 10], [30, 10]]);
		expect(print.shapes.filter((shape) => shape.kind === "text")).toMatchObject([{ text: "Tasks", x: 20, y: 50, size: 10 }]);
	});

	it("follows the round boxes, and leaves out a path that only cuts off what comes after it", async () => {
		const circle = path(MOVE, 20, 10, CURVE, 20, 15, 15, 20, 10, 20, CURVE, 5, 20, 0, 15, 0, 10, CURVE, 0, 5, 5, 0, 10, 0, CURVE, 15, 0, 20, 5, 20, 10);
		const print = await readPagePrint(page([["constructPath", OPS.endPath, [new Float32Array(square(0, 0, 200))], null], circle]), OPS);
		const [line, ...others] = linesOf(print.shapes);
		expect(others).toEqual([]);
		expect([Math.min(...line.map(([x]) => x)), Math.max(...line.map(([x]) => x)), Math.min(...line.map(([, y]) => y)), Math.max(...line.map(([, y]) => y))]).toEqual([0, 20, 280, 300]);
		expect(line[0]).toEqual(line[line.length - 1]);
	});

	it("reads the paths of a later pdf.js, which closes a line with another number", async () => {
		const print = await readPagePrint(page([path(MOVE, 0, 0, LINE, 10, 0, 3, 10, 10, 0, 10, 4)]), OPS);
		const [line] = linesOf(print.shapes);
		expect([line[0], line[1], line[line.length - 2], line[line.length - 1]]).toEqual([[0, 300], [10, 300], [0, 290], [0, 300]]);
	});

	it("puts a heading together that is printed letter by letter or with its letters set apart", async () => {
		const spaced = [item("T O P", 20, 200, 6.5, 15.8), item(" ", 35.8, 200, 6.5, 5.6), item("3", 40, 200, 6.5, 3.9), item(" ", 43.9, 200, 6.5, 5.6), item("P R I O R I T I E S", 48.1, 200, 6.5, 47)];
		const letters = [..."NOTES"].map((letter, i) => item(letter, 20 + 8 * i, 150, 10, 6, "heavy"));
		const print = await readPagePrint(page([show("x")], [...spaced, ...letters, item("J A N 2 0 2 7", 20, 100, 10, 60), item("Work", 20, 50, 10, 20), item("Home", 120, 50, 10, 25)]), OPS);
		expect(textsOf(print.shapes)).toEqual(["TOP 3 PRIORITIES", "NOTES", "JAN 2027", "Work", "Home"]);
		expect(print.shapes.map((shape) => shape.kind === "text" && shape.bold)).toEqual([false, true, false, false, false]);
	});

	it("draws the boxes a font prints as letters, and leaves out the dots it prints as letters", async () => {
		const print = await readPagePrint(page([show("x")], [item("☐", 20, 200, 10, 8), item("\u0003", 20, 180, 10, 8, "boxes"), item("q", 20, 160, 10, 1, "circles"), item("Buy milk", 40, 200, 10, 40)]), OPS);
		expect(textsOf(print.shapes)).toEqual(["Buy milk"]);
		expect(linesOf(print.shapes)).toHaveLength(2);
		expect(linesOf(print.shapes)[0]).toEqual([[21, 100], [21, 93], [27, 93], [27, 100], [21, 100]]);
	});

	it("leaves out the unseen letter LaTeX ends a heading with, and no letter that is seen", async () => {
		const white: Op[] = [["setFillRGBColor", "#ffffff"], show("g"), ["setFillRGBColor", "#000000"], ["showText", [..."Schedule"].flatMap((unicode) => [{ unicode }, -20, null])], ["setFillRGBColor", "#ffffff"], show("g"), ["setFillRGBColor", "#000000"], show("Planning")];
		const print = await readPagePrint(page(white, [{ type: "beginMarkedContent" }, item("Scheduleg", 20, 200, 10, 45), item("Planning", 120, 200, 10, 40, "nameless"), item("g", 20, 150, 10, 5)]), OPS);
		expect(textsOf(print.shapes)).toEqual(["Schedule", "Planning"]);
	});

	it("knows a scanned page, also one with the words of a text recognition laid over it unseen", async () => {
		const scan: Op[] = [["save"], ["transform", 200, 0, 0, 300, 0, 0], ["paintImageXObject", "img"], ["restore"]];
		const words = [item("Contract", 20, 200, 10, 45)];
		expect(await readPagePrint(page(scan), OPS)).toMatchObject({ picture: true, shapes: [] });
		expect(await readPagePrint(page([...scan, ["setTextRenderingMode", 3], show("Contract")], words), OPS)).toMatchObject({ picture: true, shapes: [] });
		// A form with a picture behind its words is a form.
		expect(await readPagePrint(page([...scan, show("Contract")], words), OPS)).toMatchObject({ picture: false });
		const logo: Op[] = [["save"], ["transform", 40, 0, 0, 40, 0, 0], ["paintImageXObject", "img"], ["restore"]];
		expect(await readPagePrint(page(logo), OPS)).toMatchObject({ picture: false });
	});

	it("keeps the words and says why when the lines cannot be read", async () => {
		const items = [item("Tasks", 20, 200, 10, 25)];
		const broken: [PrintedPdfPage, typeof OPS | undefined][] = [
			[page([path(9, 9)], items), OPS],
			[page([path(LINE, 1, 1)], items), OPS],
			[page([path(MOVE, 1)], items), OPS],
			[page([["constructPath", "M 0 0", null]], items), OPS],
			[page([], items), undefined],
			[{ ...page([], items), getOperatorList: undefined }, OPS],
		];
		for (const [each, ops] of broken) {
			const print = await readPagePrint(each, ops);
			expect(textsOf(print.shapes)).toEqual(["Tasks"]);
			expect(print.unread).toBeInstanceOf(Error);
		}
		expect(await readPagePrint({ ...page([show("x")]), getTextContent: async () => null }, OPS)).toMatchObject({ shapes: [], picture: false });
		await expect(readPagePrint({ ...page([]), getViewport: undefined }, OPS)).rejects.toThrow("viewport");
	});
});
