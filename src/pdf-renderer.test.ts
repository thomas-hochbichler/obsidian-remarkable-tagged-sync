import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, StandardFonts } from "pdf-lib";
import { describe, expect, it, vi } from "vitest";
import { notebookPageFrame, pageFrame, renderAnnotatedPdf, renderPagesToPdf, resolveDeviceCanvas, sceneRectToPdf, toPdfPoint } from "./pdf-renderer";
import type { TemplateShape } from "./page-template";
import { encodeGrayscalePng } from "./png-encoder";
import { parseRmV6, type RmPage, type RmStroke } from "./rm-parser";

const FIXTURE_PATH = "./test-fixtures/rmv6/normal-a-stroke-2-layers.rm";

function loadFixturePage(): RmPage {
	const data = readFileSync(FIXTURE_PATH);
	return parseRmV6(new Uint8Array(data));
}

function stroke(overrides: Partial<RmStroke>): RmStroke {
	return {
		layerId: "layer-1",
		id: "stroke-1",
		timestamp: "0001",
		penType: 17, // fineliner
		color: 0,
		brushSize: 2,
		points: [
			{ x: 0, y: 0, speed: 0, width: 0, direction: 0, pressure: 0 },
			{ x: 10, y: 10, speed: 0, width: 0, direction: 0, pressure: 0 },
		],
		...overrides,
	};
}

function pageWithStrokes(strokes: RmStroke[], paperSize?: RmPage["paperSize"]): RmPage {
	return { formatVersion: 6, layers: [{ id: "layer-1", name: null, strokes }], paperSize };
}

/** The `x y m` / `x y l` path points in a decoded content stream, in the top-origin frame `drawSvgPath` emits. */
/**
 * The transform the renderer laid over the whole page (`annotatedPageFit`). The stream is full of
 * `cm` operators -- every stroke translates to its own start, and the embedded source page to the
 * corner -- but all of those scale by 1, so the one that does not is the page's own fit, and its
 * absence is a page written out untouched.
 */
function pageFit(ops: string): { scale: number; dx: number; dy: number } {
	const scaled = Array.from(ops.matchAll(/^(-?[\d.]+) 0 0 \1 (-?[\d.]+) (-?[\d.]+) cm$/gm), (match) => ({
		scale: Number(match[1]),
		dx: Number(match[2]),
		dy: Number(match[3]),
	})).filter(({ scale }) => scale !== 1);
	return scaled[0] ?? { scale: 1, dx: 0, dy: 0 };
}

/** A point of a drawn path where the reader sees it: out of `drawSvgPath`'s top-down axis, then through the fit. */
function placedBy(ops: string, pageHeight: number): (point: { x: number; y: number }) => { x: number; y: number } {
	const { scale, dx, dy } = pageFit(ops);
	return ({ x, y }) => ({ x: x * scale + dx, y: (pageHeight - y) * scale + dy });
}

function pathPoints(ops: string): { x: number; y: number }[] {
	return Array.from(ops.matchAll(/^(-?[\d.]+) (-?[\d.]+) [ml]$/gm), (match) => ({ x: Number(match[1]), y: Number(match[2]) }));
}

/**
 * The filled rectangles in a decoded content stream, with y measured from the page bottom.
 * pdf-lib draws a rectangle as a translate to its lower-left corner plus a closed path, not
 * as PDF's own `re` operator, so both the position and the size have to be read back out.
 */
function filledRects(ops: string): { x: number; y: number; width: number; height: number }[] {
	const pattern = /1 0 0 1 (-?[\d.]+) (-?[\d.]+) cm\n(?:1 0 0 1 0 0 cm\n)*0 0 m\n0 (-?[\d.]+) l\n(-?[\d.]+) -?[\d.]+ l/g;
	return Array.from(ops.matchAll(pattern), (match) => ({
		x: Number(match[1]),
		y: Number(match[2]),
		height: Number(match[3]),
		width: Number(match[4]),
	}));
}

/** Decodes a rendered PDF's page content stream(s) into their raw operator text, and the page's /ExtGState resources, for asserting on color/opacity/blend-mode/draw-order. */
async function decodePageContent(bytes: Uint8Array, pageIndex = 0): Promise<{ ops: string; extGStates: Record<string, { ca?: number; bm?: string }> }> {
	const doc = await PDFDocument.load(bytes);
	const page = doc.getPage(pageIndex);
	const contentsRef = page.node.Contents();
	const refs = contentsRef instanceof PDFArray ? contentsRef.asArray() : [contentsRef];
	const ops = refs
		.map((ref) => {
			const contentStream = doc.context.lookup(ref) as PDFRawStream;
			const filter = contentStream.dict.get(PDFName.of("Filter"));
			return filter ? inflateSync(contentStream.contents).toString("latin1") : Buffer.from(contentStream.contents).toString("latin1");
		})
		.join("\n");

	const extGStates: Record<string, { ca?: number; bm?: string }> = {};
	const extGStateDict = page.node.Resources()?.lookupMaybe(PDFName.of("ExtGState"), PDFDict);
	for (const [key, ref] of extGStateDict?.entries() ?? []) {
		const gs = doc.context.lookup(ref, PDFDict);
		const ca = gs.lookupMaybe(PDFName.of("CA"), PDFNumber)?.asNumber();
		const bm = gs.lookupMaybe(PDFName.of("BM"), PDFName)?.toString();
		extGStates[key.toString()] = { ca, bm };
	}

	return { ops, extGStates };
}

/** pdf-lib writes a drawn string as a hex-encoded PDF string, which is what a content stream carries. */
function drawnText(value: string): string {
	return `<${[...value].map((character) => (character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(2, "0")).join("")}> Tj`;
}

describe("renderPagesToPdf", () => {
	it("renders a real page fixture into a one-page PDF", async () => {
		const page = loadFixturePage();

		const bytes = await renderPagesToPdf([page]);

		expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
		const doc = await PDFDocument.load(bytes);
		expect(doc.getPageCount()).toBe(1);
	});

	it("draws the page's typed text, so a page with text and no strokes is not a blank PDF", async () => {
		// `Schnellnotiz-8c6044dc` is this case in the corpus: 1144 characters, no ink, a 724-byte blank.
		const page: RmPage = {
			formatVersion: 6,
			layers: [],
			text: { posX: -468, posY: 234, width: 936, runs: [{ id: "1:10", text: "typed", deleted: 0 }], styles: new Map() },
		};

		const { ops } = await decodePageContent(await renderPagesToPdf([page]));

		expect(ops).toContain(drawnText("typed"));
	});

	it("draws a list item's bullet, which is the style's doing and not a character of the text", async () => {
		const page: RmPage = {
			formatVersion: 6,
			layers: [],
			text: {
				posX: -468,
				posY: 234,
				width: 936,
				runs: [{ id: "1:10", text: "an item", deleted: 0 }],
				styles: new Map([["0:0", 4]]),
			},
		};

		const { ops } = await decodePageContent(await renderPagesToPdf([page]));

		expect(ops).toContain(drawnText("an item"));
		expect(ops).toContain("<95> Tj"); // the bullet, at WinAnsi's own code point
	});

	it("grows a page to fit typed text that runs past the screen, which ink alone would not size", async () => {
		const manyLines = Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n");
		const page: RmPage = {
			formatVersion: 6,
			layers: [],
			text: { posX: -468, posY: 234, width: 936, runs: [{ id: "1:10", text: manyLines, deleted: 0 }], styles: new Map() },
		};

		const doc = await PDFDocument.load(await renderPagesToPdf([page]));

		expect(doc.getPage(0).getHeight()).toBeGreaterThan(1872 * (72 / 226));
	});

	it("throws rather than producing an empty PDF when there are no pages", async () => {
		await expect(renderPagesToPdf([])).rejects.toThrow(/no pages/);
	});

	describe("the pictures on a page", () => {
		// The device keeps a picture in a file of its own, so the scene names it and the caller brings
		// the bytes. Encoded with this repo's own encoder, so the test needs no binary fixture.
		const PICTURE = encodeGrayscalePng({ width: 4, height: 2, pixels: new Uint8Array(8).fill(128) });
		const RECT = { x: -100, y: 300, width: 200, height: 100 };

		function pageShowing(fileName: string): RmPage {
			return {
				formatVersion: 6,
				layers: [],
				images: [{ layerId: "0114", id: "0020", fileName, rect: RECT }],
				text: { posX: -468, posY: 234, width: 936, runs: [{ id: "1:10", text: "typed", deleted: 0 }], styles: new Map() },
			};
		}

		it("draws a picture at the box the scene puts it in", async () => {
			const page = pageShowing("picture.png");
			const expected = sceneRectToPdf(RECT, notebookPageFrame(page, resolveDeviceCanvas([page])));

			const { ops } = await decodePageContent(await renderPagesToPdf([page], new Map([["picture.png", PICTURE]])));

			// pdf-lib draws an image as a translate to its lower-left corner, then a scale by its size,
			// then a `Do` of its XObject -- so the box it fills is read back off two separate matrices.
			const drawn =
				/1 0 0 1 (-?[\d.]+) (-?[\d.]+) cm\n(?:1 0 0 1 0 0 cm\n)*(-?[\d.]+) 0 0 (-?[\d.]+) 0 0 cm\n(?:1 0 0 1 0 0 cm\n)*\/Image\S* Do/.exec(ops);
			expect(drawn).not.toBeNull();
			expect(Number(drawn![1])).toBeCloseTo(expected.x, 1);
			expect(Number(drawn![2])).toBeCloseTo(expected.y, 1);
			expect(Number(drawn![3])).toBeCloseTo(expected.width, 1);
			expect(Number(drawn![4])).toBeCloseTo(expected.height, 1);
		});

		it("draws it under the page's own text, which is where the device has it", async () => {
			const { ops } = await decodePageContent(await renderPagesToPdf([pageShowing("picture.png")], new Map([["picture.png", PICTURE]])));

			expect(ops.indexOf("Do")).toBeLessThan(ops.indexOf(drawnText("typed")));
		});

		it("reads the file's own bytes rather than its name, so a PNG called .jpg is still drawn", async () => {
			const { ops } = await decodePageContent(await renderPagesToPdf([pageShowing("photo.jpg")], new Map([["photo.jpg", PICTURE]])));

			expect(ops).toMatch(/\/Image\S* Do/);
		});

		it("leaves the gap where a picture's bytes never arrived, and draws the rest of the page", async () => {
			// A fetch that failed, or a file the document does not list. The page is complete but for
			// the illustration -- which is exactly what every such page looked like until now.
			const { ops } = await decodePageContent(await renderPagesToPdf([pageShowing("picture.png")], new Map()));

			expect(ops).not.toMatch(/\/Image\S* Do/);
			expect(ops).toContain(drawnText("typed"));
		});

		it("skips a file that is neither a PNG nor a JPEG instead of failing the whole render", async () => {
			const notAnImage = new Uint8Array([0x25, 0x50, 0x44, 0x46]); // "%PDF"

			const { ops } = await decodePageContent(await renderPagesToPdf([pageShowing("picture.png")], new Map([["picture.png", notAnImage]])));

			expect(ops).not.toMatch(/\/Image\S* Do/);
			expect(ops).toContain(drawnText("typed"));
		});
	});

	describe("what a page's template prints", () => {
		const line = (points: [number, number][], paint: { width?: number; stroke?: number | null; fill?: number | null }): TemplateShape => ({
			kind: "path",
			lines: [points.map(([x, y]) => ({ x, y }))],
			width: paint.width ?? 1,
			stroke: paint.stroke === undefined ? 225 : paint.stroke,
			fill: paint.fill ?? null,
		});
		const on = (page: RmPage, ...shapes: TemplateShape[]): RmPage => ({ ...page, background: { widthPx: 1404, shapes } });
		const drawn = async (page: RmPage) => (await decodePageContent(await renderPagesToPdf([page], new Map(), { background: true }))).ops;
		const PT = 72 / 226;

		it("draws a line in the template's grey and width, at its place on the page and under the ink", async () => {
			const ops = await drawn(on(pageWithStrokes([stroke({})]), line([[-702, 200], [702, 200]], { width: 2, stroke: 51 })));

			const [from, to] = [-702, 702].map((x) => toPdfPoint({ x, y: 200 }));
			expect(ops).toContain(`0.2 G\n${2 * PT} w\n${from.x} ${from.y} m\n${to.x} ${to.y} l\nS`);
			expect(ops.indexOf("0.2 G")).toBeLessThan(ops.indexOf("0 0 0 RG"));
		});

		it("closes a box, and fills an area with or without its edge", async () => {
			const box: [number, number][] = [[0, 0], [40, 0], [40, 40], [0, 40], [0, 0]];
			const ops = await drawn(on(pageWithStrokes([]), line(box, { stroke: 0 }), line(box, { stroke: null, fill: 255 }), line(box, { stroke: 0, fill: 0 }), line(box, { stroke: null })));

			expect(ops.match(/h\n(S|f\*|B\*)$/gm)).toEqual(["h\nS", "h\nf*", "h\nB*"]);
		});

		it("writes its words, bold ones in the bold font, with a dot for a letter the font does not have", async () => {
			const words = (text: string, bold: boolean): TemplateShape => ({ kind: "text", text, x: 0, y: 100, size: 40, bold });
			const ops = await drawn(on(pageWithStrokes([]), words("Monday 月", false), words("Tasks", true)));

			// The dot is one byte in the PDF's own encoding, not in UTF-16's.
			expect(ops).toContain(drawnText("Monday ·"));
			expect(ops).toContain(drawnText("Tasks"));
			expect(ops.match(/\/Helvetica-Bold\S* \S+ Tf/g)).toHaveLength(1);
		});

		// The tablet moves the ink over a fixed template.
		it("keeps it on the midline of a page widened by panning", async () => {
			const wide = pageWithStrokes([stroke({ points: [0, 900].map((x) => ({ x, y: 10, speed: 0, width: 0, direction: 0, pressure: 0 })) })], { width: 1404, height: 1872 });
			const ops = await drawn(on(wide, line([[-702, 200], [702, 200]], {})));

			const from = toPdfPoint({ x: -702, y: 200 }, notebookPageFrame(wide, resolveDeviceCanvas([wide])));
			expect(from.x).toBeGreaterThan(70);
			expect(ops).toContain(`${from.x} ${from.y} m`);
		});

		// A page read for Actions has its template too, and the switch for the PDF is another one.
		it("draws none of it unless asked, down to the last byte", async () => {
			const page = loadFixturePage();

			expect(await renderPagesToPdf([on(page, line([[0, 0], [9, 9]], {}))])).toEqual(await renderPagesToPdf([page]));
		});
	});

	it("renders the same pages to the same bytes, whatever the clock says", async () => {
		const pages = [loadFixturePage()];
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(new Date("2026-10-29T10:00:00Z"));
			const first = await renderPagesToPdf(pages);
			vi.setSystemTime(new Date("2027-03-01T18:30:05Z"));
			const second = await renderPagesToPdf(pages);

			expect(second).toEqual(first);
		} finally {
			vi.useRealTimers();
		}
	});

	it("renders a blank page (no layers) as a real, empty PDF page", async () => {
		const blank: RmPage = { formatVersion: 6, layers: [] };

		const doc = await PDFDocument.load(await renderPagesToPdf([blank]));

		expect(doc.getPageCount()).toBe(1);
	});

	it("assembles multiple pages into one PDF, in order", async () => {
		const page = loadFixturePage();

		const bytes = await renderPagesToPdf([page, page, page]);

		const doc = await PDFDocument.load(bytes);
		expect(doc.getPageCount()).toBe(3);
	});

	it("uses the reMarkable device page size for every page", async () => {
		const page = loadFixturePage();

		const bytes = await renderPagesToPdf([page]);

		const doc = await PDFDocument.load(bytes);
		const { width, height } = doc.getPage(0).getSize();
		expect(width).toBeCloseTo(447.32, 1);
		expect(height).toBeCloseTo(596.39, 1);
	});

	it("grows a page to fit ink written past the screen height, instead of clipping the scrolled part off", async () => {
		// A notebook page scrolls: the writer keeps going and the canvas keeps growing, so y=4000 is
		// ordinary ink on a screen only 1872px tall -- and a screen-height page would drop all of it.
		const scrolled = pageWithStrokes([
			stroke({
				points: [
					{ x: 0, y: 100, speed: 0, width: 0, direction: 0, pressure: 0 },
					{ x: 10, y: 4000, speed: 0, width: 0, direction: 0, pressure: 0 },
				],
			}),
		]);

		const bytes = await renderPagesToPdf([scrolled]);

		const { width, height } = (await PDFDocument.load(bytes)).getPage(0).getSize();
		expect(width).toBeCloseTo(447.32, 1); // unchanged: only the bottom moves
		expect(height).toBeCloseTo((4001 * 72) / 226, 1); // the ink's reach, plus half the stroke's width
		// ...and every point of it lands inside that page (path y is measured from the page top).
		const { ops } = await decodePageContent(bytes);
		for (const point of pathPoints(ops)) expect(point.y).toBeLessThanOrEqual(height);
	});

	it("keeps y=0 at the page top when a page grows, so ink above the fold doesn't move", async () => {
		const scrolled = pageWithStrokes([
			stroke({
				points: [
					{ x: 0, y: 100, speed: 0, width: 0, direction: 0, pressure: 0 },
					{ x: 0, y: 4000, speed: 0, width: 0, direction: 0, pressure: 0 },
				],
			}),
		]);

		const bytes = await renderPagesToPdf([scrolled]);

		const { ops } = await decodePageContent(bytes);
		const { height } = (await PDFDocument.load(bytes)).getPage(0).getSize();
		// The path is laid down top-down from an origin the renderer puts at the page's top edge...
		expect(Number(/^1 0 0 1 0 (-?[\d.]+) cm$/m.exec(ops)?.[1])).toBeCloseTo(height, 1);
		// ...so ink at y=100 stays 100px below the top, grown page or not.
		expect(pathPoints(ops)[0].y).toBeCloseTo((100 * 72) / 226, 1);
	});

	it("counts a text highlight's rectangles as ink when sizing a grown page", async () => {
		const highlighted: RmPage = {
			formatVersion: 6,
			layers: [{ id: "layer-1", name: null, strokes: [] }],
			highlights: [{ id: "hl-1", color: 3, text: "", rects: [{ x: 0, y: 3000, width: 100, height: 20 }] }],
		};

		const { height } = (await PDFDocument.load(await renderPagesToPdf([highlighted]))).getPage(0).getSize();

		expect(height).toBeCloseTo((3020 * 72) / 226, 1);
	});

	it("doesn't grow a page for a non-physical outlier y (decode noise), which would stretch it to hundreds of inches", async () => {
		// The counterpart of the x-outlier guard above: real fixtures carry a few garbage
		// coordinates, and one of them must not size the page the rest of the ink is drawn on.
		const noisy = pageWithStrokes([
			stroke({
				points: [
					{ x: 10, y: 10, speed: 0, width: 0, direction: 0, pressure: 0 },
					{ x: 10, y: 1e38, speed: 0, width: 0, direction: 0, pressure: 0 },
				],
			}),
		]);

		expect((await PDFDocument.load(await renderPagesToPdf([noisy]))).getPage(0).getSize().height).toBeCloseTo(596.39, 1);
	});

	it("renders on the larger Paper Pro canvas when a stroke's x falls outside the reMarkable 1/2 frame", async () => {
		// x=800 is past the 1/2 half-width (702) but within the Paper Pro frame -- only the wider
		// Paper Pro canvas could have produced it, so the page must be sized (and strokes mapped) for it.
		const paperPro = pageWithStrokes([
			stroke({
				points: [
					{ x: 800, y: 100, speed: 0, width: 0, direction: 0, pressure: 0 },
					{ x: 810, y: 200, speed: 0, width: 0, direction: 0, pressure: 0 },
				],
			}),
		]);

		const { width, height } = (await PDFDocument.load(await renderPagesToPdf([paperPro]))).getPage(0).getSize();

		expect(width).toBeCloseTo((1620 * 72) / 229, 1); // 509.43
		expect(height).toBeCloseTo((2160 * 72) / 229, 1); // 679.24
	});

	it("stays on the reMarkable 1/2 canvas when only a non-physical outlier exceeds the frame (decode noise)", async () => {
		// A single garbage coordinate (some files decode a few) must not masquerade as a wider device.
		const noisy = pageWithStrokes([
			stroke({
				points: [
					{ x: 1e38, y: 0, speed: 0, width: 0, direction: 0, pressure: 0 },
					{ x: 10, y: 10, speed: 0, width: 0, direction: 0, pressure: 0 },
				],
			}),
		]);

		expect((await PDFDocument.load(await renderPagesToPdf([noisy]))).getPage(0).getSize().width).toBeCloseTo(447.32, 1);
	});

	it("widens the page to the device's expanded canvas when ink runs past the screen edge", async () => {
		// A notebook page's canvas expands sideways by one step -- the device's own exports are
		// 445x594pt normally and 594x594 when expanded, i.e. 1404 -> 1872px, the portrait height.
		// Nothing grew the box sideways before, so this ink was clipped away.
		const expanded = pageWithStrokes(
			[
				stroke({
					points: [
						{ x: 800, y: 100, speed: 0, width: 0, direction: 0, pressure: 0 },
						{ x: 810, y: 200, speed: 0, width: 0, direction: 0, pressure: 0 },
					],
				}),
			],
			{ width: 1404, height: 1872 },
		);

		const { width, height } = (await PDFDocument.load(await renderPagesToPdf([expanded]))).getPage(0).getSize();

		expect(width).toBeCloseTo((1872 * 72) / 226, 1); // 596.39 -- the device's 594pt wide page
		expect(height).toBeCloseTo((1872 * 72) / 226, 1); // unchanged: only the width steps
	});

	it("takes the Paper Pro's own expansion step, not the reMarkable 1/2's", async () => {
		const expanded = pageWithStrokes(
			[
				stroke({
					points: [
						{ x: 900, y: 100, speed: 0, width: 0, direction: 0, pressure: 0 },
						{ x: 950, y: 200, speed: 0, width: 0, direction: 0, pressure: 0 },
					],
				}),
			],
			{ width: 1620, height: 2160 },
		);

		const { width } = (await PDFDocument.load(await renderPagesToPdf([expanded]))).getPage(0).getSize();

		expect(width).toBeCloseTo((2160 * 72) / 229, 1); // 679.24
	});

	it("leaves the page at screen width when its ink fits, so an unexpanded page is sized exactly as before", async () => {
		const fits = pageWithStrokes(
			[
				stroke({
					points: [
						{ x: -700, y: 100, speed: 0, width: 0, direction: 0, pressure: 0 },
						{ x: 700, y: 200, speed: 0, width: 0, direction: 0, pressure: 0 },
					],
				}),
			],
			{ width: 1404, height: 1872 },
		);

		const { width } = (await PDFDocument.load(await renderPagesToPdf([fits]))).getPage(0).getSize();

		expect(width).toBeCloseTo(447.32, 1);
	});

	it("does not widen the page for a non-physical outlier, the same guard detectCanvas applies", async () => {
		const noisy = pageWithStrokes(
			[
				stroke({
					points: [
						{ x: 1e38, y: 0, speed: 0, width: 0, direction: 0, pressure: 0 },
						{ x: 10, y: 10, speed: 0, width: 0, direction: 0, pressure: 0 },
					],
				}),
			],
			{ width: 1404, height: 1872 },
		);

		const { width } = (await PDFDocument.load(await renderPagesToPdf([noisy]))).getPage(0).getSize();

		expect(width).toBeCloseTo(447.32, 1);
	});

	it("renders an empty scene (no strokes) without throwing", async () => {
		const emptyPage: RmPage = { formatVersion: 6, layers: [] };

		const bytes = await renderPagesToPdf([emptyPage]);

		const doc = await PDFDocument.load(bytes);
		expect(doc.getPageCount()).toBe(1);
	});

	it("maps reMarkable's horizontally-centered x origin to the PDF's left-origin x", () => {
		// x=0 in a .rm file is the page's vertical midline (confirmed against real
		// device data, which ranges roughly -700..+720 for a 1404px-wide page),
		// not the left edge -- unlike y, which is already top-origin.
		expect(toPdfPoint({ x: 0, y: 0 }).x).toBeCloseTo(447.32 / 2, 1);
		expect(toPdfPoint({ x: -702, y: 0 }).x).toBeCloseTo(0, 1);
		expect(toPdfPoint({ x: 702, y: 0 }).x).toBeCloseTo(447.32, 1);
	});

	// Gap G08. This test was named "renders a single-point stroke (a tap) without throwing" and
	// asserted the page count -- so replacing the single-point branch with an early `return` passed
	// all 996 tests. A tap is the dot on an i, a full stop, a decimal point: the ink that carries the
	// most meaning per mark, and the ink whose absence is hardest to spot in a render of a full page.
	//
	// `page-rasterizer.test.ts` has the same fixture and asserts the pixel. This asserts the drawing.
	it("draws a single-point stroke (a tap) as a filled dot, not as nothing at all", async () => {
		const tapPage: RmPage = {
			formatVersion: 6,
			layers: [
				{
					id: "layer-1",
					name: null,
					strokes: [
						{
							layerId: "layer-1",
							id: "stroke-1",
							timestamp: "0001",
							penType: 17,
							color: 0,
							brushSize: 2,
							points: [{ x: 100, y: 100, speed: 0, width: 0, direction: 0, pressure: 0 }],
						},
					],
				},
			],
		};

		const bytes = await renderPagesToPdf([tapPage]);
		const blank = await renderPagesToPdf([{ formatVersion: 6, layers: [{ id: "layer-1", name: null, strokes: [] }] }]);

		const doc = await PDFDocument.load(bytes);
		expect(doc.getPageCount()).toBe(1);

		// A circle is four beziers and a fill. Compared against the same page with no strokes, so the
		// assertion is about the tap rather than about pdf-lib's per-page boilerplate.
		const { ops } = await decodePageContent(bytes);
		const { ops: emptyOps } = await decodePageContent(blank);
		expect(ops).toMatch(/\bc\b/); // a curve operator
		expect(ops).toMatch(/\bf\b/); // filled, not stroked: a dot has no outline
		expect(emptyOps).not.toMatch(/\bc\b/);

		// And it has a size. A circle drawn at radius zero still emits every one of those operators,
		// so "there are curves" does not say the dot is visible -- but a zero-radius path only ever
		// names the centre, twice.
		// And it covers some of the page. A circle drawn at radius zero still emits every one of those
		// operators, so "there are curves" does not say the dot is visible -- but its path would then
		// name the centre over and over, and span nothing.
		const path = (ops.match(/^[-\d. ]+[mc]$/gm) ?? []).flatMap((line) => line.split(" ").slice(0, -1).map(Number));
		const xs = path.filter((_, i) => i % 2 === 0);
		expect(Math.max(...xs) - Math.min(...xs)).toBeGreaterThan(0);
	});

	it("renders every known colorId in its correct color, and falls back to black for an unmapped one", async () => {
		const blue = stroke({ color: 6 }); // BLUE
		const unmapped = stroke({ color: 42 });

		const bytes = await renderPagesToPdf([pageWithStrokes([blue, unmapped])]);

		const { ops } = await decodePageContent(bytes);
		expect(ops).toContain("0.3058823529411765 0.4117647058823529 0.788235294117647 RG"); // BLUE = (78, 105, 201)
		expect(ops).toContain("0 0 0 RG"); // unmapped colorId falls back to black
	});

	it("renders a highlighter stroke at full strength with a Multiply blend, using its true color from color_rgba", async () => {
		const highlighter = stroke({ penType: 18, color: 9, colorRgba: { r: 10, g: 20, b: 30 } });

		const bytes = await renderPagesToPdf([pageWithStrokes([highlighter])]);

		const { ops, extGStates } = await decodePageContent(bytes);
		expect(ops).toContain("0.0392156862745098 0.0784313725490196 0.11764705882352941 RG");
		expect(Object.values(extGStates)).toContainEqual({ ca: 1, bm: "/Multiply" });
	});

	/**
	 * Paper Pro firmware writes a stroke's real color as a palette id (e.g. 3 = YELLOW) while
	 * filling color_rgba with an opaque-black placeholder -- the reverse of the HIGHLIGHT-9
	 * convention. Preferring color_rgba unconditionally rendered those strokes black.
	 */
	it("prefers a known palette id over color_rgba, which only resolves the HIGHLIGHT placeholder", async () => {
		const highlighter = stroke({ penType: 18, color: 3, colorRgba: { r: 0, g: 0, b: 0 } });

		const bytes = await renderPagesToPdf([pageWithStrokes([highlighter])]);

		const { ops } = await decodePageContent(bytes);
		expect(ops).toContain("0.984313725490196 0.9686274509803922 0.09803921568627451 RG"); // YELLOW (251, 247, 25)
	});

	it("draws highlighter/shader strokes before every other stroke on the page, regardless of original order", async () => {
		const ink = stroke({ penType: 17, color: 0 });
		const highlighter = stroke({ penType: 5, color: 9, colorRgba: { r: 1, g: 2, b: 3 } });

		const bytes = await renderPagesToPdf([pageWithStrokes([ink, highlighter])]);

		const { ops } = await decodePageContent(bytes);
		const highlighterOpIndex = ops.indexOf("gs");
		const inkColorIndex = ops.indexOf("0 0 0 RG");
		expect(highlighterOpIndex).toBeGreaterThan(-1);
		expect(highlighterOpIndex).toBeLessThan(inkColorIndex);
	});

	it("treats SHADER (23) the same as a highlighter", async () => {
		const shader = stroke({ penType: 23, color: 9, colorRgba: { r: 5, g: 6, b: 7 } });

		const bytes = await renderPagesToPdf([pageWithStrokes([shader])]);

		const { extGStates } = await decodePageContent(bytes);
		expect(Object.values(extGStates)).toContainEqual({ ca: 1, bm: "/Multiply" });
	});

	it("takes a highlighter's width from the recorded point width, not from the near-1 thickness_scale that would render a hairline", async () => {
		const banded = (width: number, penType: number) =>
			stroke({
				penType,
				color: 9,
				brushSize: 1, // what a device highlighter actually carries
				points: [
					{ x: 0, y: 0, speed: 0, width, direction: 0, pressure: 0 },
					{ x: 10, y: 10, speed: 0, width, direction: 0, pressure: 0 },
				],
			});
		const strokes = [
			banded(120, 18), // device highlighter: 120 quarter-px -> 30 px
			banded(48, 23), // shader -> 12 px
		];

		const bytes = await renderPagesToPdf([pageWithStrokes(strokes)]);

		const { ops } = await decodePageContent(bytes);
		const widths = Array.from(ops.matchAll(/([\d.]+) w\b/g), (match) => Number(match[1]));
		expect(widths).toHaveLength(2);
		for (const [i, px] of [30, 12].entries()) expect(widths[i]).toBeCloseTo((px * 72) / 226, 6);
	});

	it("takes a pen's width from the mean recorded point width, not from the thickness_scale that draws it 2x too thin", async () => {
		// A device fineliner: thickness_scale 2, but the ink it actually laid down is 16 quarter-px
		// (4px) wide. Drawing it at thickness_scale is the 2.00x median under-thickening measured
		// across the 80-page corpus.
		const pen = (widths: number[]) =>
			stroke({
				penType: 17,
				color: 0,
				brushSize: 2,
				points: widths.map((width, i) => ({ x: i * 10, y: 0, speed: 0, width, direction: 0, pressure: 0 })),
			});
		const strokes = [
			pen([16, 16, 16]), // constant, as pen 17 is on every corpus stroke -> 4px
			pen([12, 16, 20]), // varying: the mean, not the widest -- the taper is not modeled
		];

		const bytes = await renderPagesToPdf([pageWithStrokes(strokes)]);

		const { ops } = await decodePageContent(bytes);
		const widths = Array.from(ops.matchAll(/([\d.]+) w\b/g), (match) => Number(match[1]));
		expect(widths).toHaveLength(2);
		for (const [i, px] of [4, 4].entries()) expect(widths[i]).toBeCloseTo((px * 72) / 226, 6);
	});

	it("falls back to thickness_scale for a pen whose points record no width, so pre-width files still render", async () => {
		const widthless = stroke({ penType: 17, color: 0, brushSize: 3 });

		const bytes = await renderPagesToPdf([pageWithStrokes([widthless])]);

		const { ops } = await decodePageContent(bytes);
		const widths = Array.from(ops.matchAll(/([\d.]+) w\b/g), (match) => Number(match[1]));
		expect(widths).toEqual([expect.closeTo((3 * 72) / 226, 6)]);
	});

	it("varies a calligraphy stroke's width per segment from the recorded point widths, instead of flattening it to thickness_scale", async () => {
		const calligraphy = stroke({
			penType: 21,
			color: 0,
			brushSize: 2,
			points: [8, 16, 24].map((width, i) => ({ x: i * 10, y: 0, speed: 0, width, direction: 0, pressure: 0 })),
		});

		const bytes = await renderPagesToPdf([pageWithStrokes([calligraphy])]);

		const { ops } = await decodePageContent(bytes);
		const widths = Array.from(ops.matchAll(/([\d.]+) w\b/g), (match) => Number(match[1]));
		expect(widths).toHaveLength(2); // one per segment, not one for the stroke
		// each segment takes the mean of its endpoints' widths, in quarter-pixels
		for (const [i, px] of [(8 + 16) / 2 / 4, (16 + 24) / 2 / 4].entries()) expect(widths[i]).toBeCloseTo((px * 72) / 226, 6);
	});

	it("draws each stroke as a single path, so overlapping segments of a translucent marker don't composite twice", async () => {
		const marker = stroke({
			penType: 18,
			color: 9,
			points: [0, 1, 2, 3].map((i) => ({ x: i * 10, y: 0, speed: 0, width: 120, direction: 0, pressure: 0 })),
		});

		const bytes = await renderPagesToPdf([pageWithStrokes([marker])]);

		const { ops } = await decodePageContent(bytes);
		expect(ops.match(/^S$/gm)).toHaveLength(1); // one stroke operator for the whole polyline
		expect(ops.match(/ l$/gm)).toHaveLength(3); // ...covering all three segments
	});
});

describe("renderAnnotatedPdf", () => {
	const A4 = { width: 595.276, height: 841.89 };

	async function makeSource(pageCount: number, size = A4): Promise<Uint8Array> {
		const doc = await PDFDocument.create();
		for (let i = 0; i < pageCount; i++) {
			const page = doc.addPage([size.width, size.height]);
			page.drawRectangle({ x: 20, y: 20, width: 200, height: 200 }); // give the page a content stream so it can be embedded
		}
		return doc.save();
	}

	it("throws rather than producing an empty PDF when there are no pages", async () => {
		await expect(renderAnnotatedPdf(await makeSource(1), [])).rejects.toThrow(/no pages/);
	});

	it("produces one output page per input page, each at its own source page's size", async () => {
		const source = await makeSource(3);

		const bytes = await renderAnnotatedPdf(source, [
			{ sourceIndex: 0, annotations: null },
			{ sourceIndex: 1, annotations: null },
			{ sourceIndex: 2, annotations: null },
		]);

		const doc = await PDFDocument.load(bytes);
		expect(doc.getPageCount()).toBe(3);
		// The source page's own size -- annotations are placed in the page's frame, so rescaling
		// the page onto a device-sized canvas would only move every stroke off the words it marks.
		expect(doc.getPage(0).getSize()).toEqual({ width: A4.width, height: A4.height });
	});

	/**
	 * A page added on the device behind a PDF's last page has no `cPages.redir`, so it lands past the
	 * source's last index -- and being a notebook page, it can be scrolled far taller than a screen.
	 * Sized to the device canvas it lost 58 % of its height, silently, in every document with one.
	 */
	it("sizes a page with no source page to its own ink rather than to the device screen", async () => {
		const tall = stroke({
			points: [
				{ x: -900, y: 100, speed: 0, width: 8, direction: 0, pressure: 1 },
				{ x: 900, y: 5000, speed: 0, width: 8, direction: 0, pressure: 1 },
			],
		});

		const bytes = await renderAnnotatedPdf(await makeSource(1), [
			{ sourceIndex: 0, annotations: null },
			{ sourceIndex: 1, annotations: pageWithStrokes([tall], { width: 1404, height: 1872 }) },
		]);

		const doc = await PDFDocument.load(bytes);
		const { width, height } = doc.getPage(1).getSize();
		// 1872 px of screen is 596 pt at the device's 226 dpi; the ink reaches 5000 px, i.e. ~1593 pt.
		expect(height).toBeGreaterThan(1590);
		// And wide enough for ink 900 px either side of the midline, which a 1404 px screen is not.
		expect(width).toBeGreaterThan(2 * 900 * (72 / 226));
	});

	// Issue #247: a page added on the device can carry typed text, and with no ink on it the page was
	// written out blank -- the text was neither drawn nor counted when the sheet was sized.
	it("draws the typed text of a page with no source page, so a typed-only added page is not blank", async () => {
		const typed: RmPage = {
			formatVersion: 6,
			layers: [],
			text: { posX: -468, posY: 234, width: 936, runs: [{ id: "1:10", text: "typed", deleted: 0 }], styles: new Map() },
		};

		const { ops } = await decodePageContent(await renderAnnotatedPdf(await makeSource(1), [{ sourceIndex: 1, annotations: typed }]));

		expect(ops).toContain(drawnText("typed"));
	});

	it("sizes a page with no source page to typed text that runs past the screen", async () => {
		const manyLines = Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n");
		const typed: RmPage = {
			formatVersion: 6,
			layers: [],
			text: { posX: -468, posY: 234, width: 936, runs: [{ id: "1:10", text: manyLines, deleted: 0 }], styles: new Map() },
		};

		const doc = await PDFDocument.load(await renderAnnotatedPdf(await makeSource(1), [{ sourceIndex: 1, annotations: typed }]));

		expect(doc.getPage(0).getHeight()).toBeGreaterThan(1872 * (72 / 226));
	});

	it("does not grow a page with no source page for blank lines typed below its text", async () => {
		const typed: RmPage = {
			formatVersion: 6,
			layers: [],
			text: { posX: -468, posY: 234, width: 936, runs: [{ id: "1:10", text: `typed${"\n".repeat(60)}`, deleted: 0 }], styles: new Map() },
		};

		const doc = await PDFDocument.load(await renderAnnotatedPdf(await makeSource(1), [{ sourceIndex: 1, annotations: typed }]));

		expect(doc.getPage(0).getHeight()).toBeCloseTo(1872 * (72 / 226), 1);
	});

	it("draws the typed text of every added page, not only the first", async () => {
		const typedPage = (text: string): RmPage => ({
			formatVersion: 6,
			layers: [],
			text: { posX: -468, posY: 234, width: 936, runs: [{ id: "1:10", text, deleted: 0 }], styles: new Map() },
		});

		const bytes = await renderAnnotatedPdf(await makeSource(1), [
			{ sourceIndex: 1, annotations: typedPage("first") },
			{ sourceIndex: 2, annotations: typedPage("second") },
		]);

		expect((await decodePageContent(bytes, 0)).ops).toContain(drawnText("first"));
		expect((await decodePageContent(bytes, 1)).ops).toContain(drawnText("second"));
	});

	it("keeps the device canvas for a page with no source page and no ink to measure", async () => {
		const bytes = await renderAnnotatedPdf(await makeSource(1), [
			{ sourceIndex: 0, annotations: null },
			{ sourceIndex: 1, annotations: null },
		]);

		const doc = await PDFDocument.load(bytes);
		expect(doc.getPage(1).getSize().height).toBeCloseTo(1872 * (72 / 226), 1);
	});

	/**
	 * The placement regression: a marker highlight from the book *Reading Comprehension - How to
	 * Retain More of Every Book You Read*, drawn on a Paper Pure over the words "changes the past."
	 * -- which sit at x 67.2-160.0, y 246.4-260.5 down from the top of that A4 page. The device
	 * records it against the page at its own DPI (226), so `x = -728` is 934.2 px left of the page's
	 * midline, not of a 1404 px screen's. Reading those numbers as screen coordinates put the band
	 * about three text lines below the quote and a quarter too wide.
	 */
	it("places annotations on the source page they were drawn on, in the page's own frame", async () => {
		const highlight = stroke({
			penType: 18,
			points: [
				{ x: -728, y: 810, speed: 0, width: 170, direction: 0, pressure: 0 },
				{ x: -452, y: 810, speed: 0, width: 170, direction: 0, pressure: 0 },
			],
		});

		const bytes = await renderAnnotatedPdf(await makeSource(1), [
			{ sourceIndex: 0, annotations: pageWithStrokes([highlight], { width: 1404, height: 1872 }) },
		]);

		const [start, end] = pathPoints((await decodePageContent(bytes)).ops);
		expect(start.x).toBeCloseTo(65.7, 1);
		expect(end.x).toBeCloseTo(153.6, 1);
		expect(start.y).toBeCloseTo(258.05, 2); // down from the page top, i.e. on the line it marks
		expect(end.y).toBeCloseTo(258.05, 2);
	});

	/**
	 * Highlighting selected text in the reader records rectangles, not marker strokes -- so a page
	 * whose highlights all came from text selection has no highlighter strokes at all, and rendering
	 * strokes alone dropped every one of them.
	 */
	it("renders a text highlight's rectangles onto the page it marks", async () => {
		const page: RmPage = {
			formatVersion: 6,
			layers: [],
			paperSize: { width: 1404, height: 1872 },
			// The "“Reading" run from the reported book, rounded: it covers x 472.5-524.6, y 231.6-244.9 pt
			// down the A4 page -- exactly the word the reader highlighted.
			highlights: [{ id: "hl-1", color: 9, text: "", colorRgba: { r: 242, g: 158, b: 255 }, rects: [{ x: 549, y: 727, width: 163.5, height: 42 }] }],
		};

		const bytes = await renderAnnotatedPdf(await makeSource(1), [{ sourceIndex: 0, annotations: page }]);

		const { ops, extGStates } = await decodePageContent(bytes);
		const [rect] = filledRects(ops);
		expect(rect.x).toBeCloseTo(472.5, 1);
		expect(rect.width).toBeCloseTo(52.1, 1);
		expect(A4.height - rect.y - rect.height).toBeCloseTo(231.6, 1); // top edge, measured down the page
		expect(ops).toContain("0.9490196078431372 0.6196078431372549 1 rg"); // its true color, filled not stroked
		// Multiply, so the words underneath stay legible -- the fill alpha pdf-lib sets for a filled
		// rectangle is the non-stroking `ca`, which this decoder doesn't read.
		expect(Object.values(extGStates).map((state) => state.bm)).toContain("/Multiply");
	});

	/**
	 * The digest reads a highlight's position without rendering anything, so the helper it uses has to
	 * land on the same points the renderer draws: these are the numbers the test above asserts on the
	 * decoded content stream, for the same rect and the same page.
	 */
	it("exposes that same rectangle placement through sceneRectToPdf", () => {
		const frame = pageFrame(A4.width, A4.height, resolveDeviceCanvas([]));

		const rect = sceneRectToPdf({ x: 549, y: 727, width: 163.5, height: 42 }, frame);

		expect(rect.x).toBeCloseTo(472.5, 1);
		expect(rect.width).toBeCloseTo(52.1, 1);
		expect(rect.height).toBeCloseTo(13.4, 1);
		expect(A4.height - rect.y - rect.height).toBeCloseTo(231.6, 1); // top edge, measured down the page
	});

	/**
	 * The Paper Pro bug from issue 04: a yellow smart highlight synced as opaque black bars.
	 * Its glyph block names the real color as palette id 3 (YELLOW) and carries an
	 * opaque-black color_rgba placeholder, so preferring color_rgba drew black.
	 */
	it("renders a text highlight in its palette color when color_rgba is only a black placeholder", async () => {
		const page: RmPage = {
			formatVersion: 6,
			layers: [],
			paperSize: { width: 1404, height: 1872 },
			highlights: [{ id: "hl-1", color: 3, text: "", colorRgba: { r: 0, g: 0, b: 0 }, rects: [{ x: 549, y: 727, width: 163.5, height: 42 }] }],
		};

		const bytes = await renderAnnotatedPdf(await makeSource(1), [{ sourceIndex: 0, annotations: page }]);

		const { ops } = await decodePageContent(bytes);
		expect(ops).toContain("0.984313725490196 0.9686274509803922 0.09803921568627451 rg"); // YELLOW (251, 247, 25)
	});

	// A page marked once in each colour with the Paper Pro's gesture (2026-11-02): blue, orange and
	// grey arrive as ids 14-16 beside a black placeholder, and synced as black bars over the text.
	it("renders the Paper Pro's blue, orange and grey highlight ids in their colours", async () => {
		const rect = { x: 549, y: 727, width: 163.5, height: 42 };
		const page: RmPage = {
			formatVersion: 6,
			layers: [],
			paperSize: { width: 1404, height: 1872 },
			highlights: [14, 15, 16].map((color) => ({ id: `hl-${color}`, color, text: "", colorRgba: { r: 0, g: 0, b: 0 }, rects: [rect] })),
		};

		const { ops } = await decodePageContent(await renderAnnotatedPdf(await makeSource(1), [{ sourceIndex: 0, annotations: page }]));

		expect(ops).toContain("0.7450980392156863 0.9176470588235294 0.996078431372549 rg"); // blue (190, 234, 254)
		expect(ops).toContain("1 0.7647058823529411 0.5490196078431373 rg"); // orange (255, 195, 140)
		expect(ops).toContain("0.7803921568627451 0.7803921568627451 0.7764705882352941 rg"); // grey (199, 199, 198)
	});

	it("renders a highlight of an id it does not know in yellow rather than its black placeholder", async () => {
		const page: RmPage = {
			formatVersion: 6,
			layers: [{ id: "layer-1", name: null, strokes: [stroke({ penType: 18, color: 42, colorRgba: { r: 0, g: 0, b: 0 } })] }],
			paperSize: { width: 1404, height: 1872 },
			highlights: [{ id: "hl-1", color: 42, text: "", colorRgba: { r: 0, g: 0, b: 0 }, rects: [{ x: 549, y: 727, width: 163.5, height: 42 }] }],
		};

		const { ops } = await decodePageContent(await renderAnnotatedPdf(await makeSource(1), [{ sourceIndex: 0, annotations: page }]));

		expect(ops).toContain("0.984313725490196 0.9686274509803922 0.09803921568627451 rg"); // the text highlight
		expect(ops).toContain("0.984313725490196 0.9686274509803922 0.09803921568627451 RG"); // the marker swipe
		expect(ops).not.toMatch(/^0 0 0 (rg|RG)$/m);
	});

	it("draws text highlights under the ink that annotates them", async () => {
		const page: RmPage = {
			formatVersion: 6,
			layers: [{ id: "layer-1", name: null, strokes: [stroke({})] }],
			highlights: [{ id: "hl-1", color: 9, text: "", rects: [{ x: 0, y: 0, width: 10, height: 10 }] }],
		};

		const { ops } = await decodePageContent(await renderAnnotatedPdf(await makeSource(1), [{ sourceIndex: 0, annotations: page }]));

		expect(ops.indexOf("\nf\n")).toBeLessThan(ops.indexOf("\nS\n")); // rectangle filled before the stroke is drawn
	});

	it("scales annotations by the DPI of the screen the scene declares", async () => {
		const mark = stroke({
			points: [
				{ x: -728, y: 810, speed: 0, width: 0, direction: 0, pressure: 0 },
				{ x: -452, y: 810, speed: 0, width: 0, direction: 0, pressure: 0 },
			],
		});
		const at = async (paperSize: RmPage["paperSize"]) => {
			const bytes = await renderAnnotatedPdf(await makeSource(1), [{ sourceIndex: 0, annotations: pageWithStrokes([mark], paperSize) }]);
			return pathPoints((await decodePageContent(bytes)).ops);
		};

		// Same stroke, same page: only the declared device's DPI (226 vs 229) moves it.
		expect((await at({ width: 1404, height: 1872 }))[0].x).toBeCloseTo(65.7, 1);
		expect((await at({ width: 1620, height: 2160 }))[0].x).toBeCloseTo(68.7, 1);
	});

	it("embeds the source page as an XObject when the page is in range", async () => {
		const bytes = await renderAnnotatedPdf(await makeSource(1), [{ sourceIndex: 0, annotations: null }]);
		// The embedded source page shows up as a Form XObject in the output.
		expect(new TextDecoder("latin1").decode(bytes)).toContain("/XObject");
	});

	describe("a paper whose pages share a font and a picture", () => {
		// What a real paper looks like to the renderer: every page draws on the same font and the same
		// logo, which the source stores once. Noise, so the picture does not compress away.
		async function makeSharedSource(pageCount: number): Promise<Uint8Array> {
			const doc = await PDFDocument.create();
			const font = await doc.embedFont(StandardFonts.Helvetica);
			let seed = 1;
			const pixels = Uint8Array.from({ length: 200 * 200 }, () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) & 0xff);
			const logo = await doc.embedPng(encodeGrayscalePng({ width: 200, height: 200, pixels }));
			for (let i = 0; i < pageCount; i++) {
				const page = doc.addPage([A4.width, A4.height]);
				page.drawText(`Page ${i + 1}`, { x: 50, y: 700, size: 12, font });
				page.drawImage(logo, { x: 50, y: 400, width: 200, height: 200 });
			}
			return doc.save();
		}

		const fontObjects = (doc: PDFDocument): number =>
			doc.context.enumerateIndirectObjects().filter(([, object]) => object instanceof PDFDict && object.get(PDFName.of("Type")) === PDFName.of("Font")).length;

		const wholePaper = (pageCount: number) => Array.from({ length: pageCount }, (_, sourceIndex) => ({ sourceIndex, annotations: null }));

		it("carries the shared font once, as the source does, not once per page", async () => {
			const source = await makeSharedSource(10);

			const bytes = await renderAnnotatedPdf(source, wholePaper(10));

			expect(fontObjects(await PDFDocument.load(bytes))).toBe(fontObjects(await PDFDocument.load(source)));
		});

		it("stays near the source's size, where copying the picture per page made it eight times larger", async () => {
			const source = await makeSharedSource(10);

			const bytes = await renderAnnotatedPdf(source, wholePaper(10));

			// What is left is each page's own wrapper, a few hundred bytes -- large beside this fixture's
			// 1 kB pages, small beside a real paper's.
			expect(bytes.length).toBeLessThan(source.length * 2);
		});
	});

	/**
	 * Zotero is told a render changed by its MD5, so the same tablet state has to give the same file on
	 * every device and at every hour. pdf-lib stamped the time of the render into it.
	 */
	it("renders the same pages to the same bytes, whatever the clock says", async () => {
		const source = await makeSource(2);
		const pages = [
			{ sourceIndex: 0, annotations: pageWithStrokes([stroke({})]) },
			{ sourceIndex: 1, annotations: null },
		];
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(new Date("2026-10-29T10:00:00Z"));
			const first = await renderAnnotatedPdf(source, pages);
			vi.setSystemTime(new Date("2027-03-01T18:30:05Z"));
			const second = await renderAnnotatedPdf(source, pages);

			expect(second).toEqual(first);
		} finally {
			vi.useRealTimers();
		}
	});

	it("draws the annotation strokes over the page", async () => {
		const annotations: RmPage = pageWithStrokes([stroke({}), stroke({})]);

		const bytes = await renderAnnotatedPdf(await makeSource(1), [{ sourceIndex: 0, annotations }]);
		const { ops } = await decodePageContent(bytes);

		expect(ops.match(/^S$/gm)).toHaveLength(2); // both strokes stroked
	});

	/**
	 * The reported loss, and the reason this feature exists at all. The device does not stop the pen at
	 * the paper's edge: a reader who zooms the page out writes beside it, and a page sized to its source
	 * page draws that ink nowhere. Both readers who hit it saw the same thing -- a margin note cut off
	 * partway through its first word, at the edge of the page.
	 */
	it("shrinks the page onto its own paper for ink written off its right edge", async () => {
		// An A4 page is 1868 px wide at 226 dpi, so its right edge is 934 px from the midline. This note
		// runs to 1100, i.e. some 53 pt of handwriting in the air beside the page.
		const margin = stroke({
			points: [
				{ x: 1000, y: 800, speed: 0, width: 8, direction: 0, pressure: 1 },
				{ x: 1100, y: 800, speed: 0, width: 8, direction: 0, pressure: 1 },
			],
		});

		const bytes = await renderAnnotatedPdf(await makeSource(1), [
			{ sourceIndex: 0, annotations: pageWithStrokes([margin], { width: 1404, height: 1872 }) },
		]);

		// The sheet the ink needs is 648.1 pt wide, so the page it has to fit gives up 8 %.
		const box = (await PDFDocument.load(bytes)).getPage(0).getMediaBox();
		expect(box).toMatchObject({ x: 0, y: 0, width: A4.width, height: A4.height });
		const { ops } = await decodePageContent(bytes);
		expect(pageFit(ops).scale).toBeCloseTo(A4.width / 648.1, 3);
		const [start, end] = pathPoints(ops).map(placedBy(ops, A4.height));
		expect(start.x).toBeCloseTo(566.0, 0);
		expect(end.x).toBeCloseTo(A4.width, 1); // the last point of the note, now hard against the page's own edge
	});

	/** Ink off the left edge or the bottom moves the whole composition, page and all, back onto the sheet. */
	it("moves the page over for ink that runs off the left edge or the bottom", async () => {
		const margin = stroke({
			points: [
				{ x: -1000, y: 2700, speed: 0, width: 8, direction: 0, pressure: 1 },
				{ x: -980, y: 2700, speed: 0, width: 8, direction: 0, pressure: 1 },
			],
		});

		const bytes = await renderAnnotatedPdf(await makeSource(1), [
			{ sourceIndex: 0, annotations: pageWithStrokes([margin], { width: 1404, height: 1872 }) },
		]);

		// 20.9 pt of ink left of the paper (1000 px out against a 934 px half-width) and 18.3 pt below it
		// (2700 px down a page 2642 px tall); the wider overhang decides the scale.
		const box = (await PDFDocument.load(bytes)).getPage(0).getMediaBox();
		expect(box).toMatchObject({ x: 0, y: 0, width: A4.width, height: A4.height });
		const { ops } = await decodePageContent(bytes);
		expect(pageFit(ops).scale).toBeCloseTo(A4.width / (A4.width + 20.97), 3);
		const [start] = pathPoints(ops).map(placedBy(ops, A4.height));
		expect(start.x).toBeCloseTo(0, 1); // the outermost ink, now the page's own left edge
		expect(start.y).toBeCloseTo(10.95, 1); // and clear of the bottom, the sheet being shorter than the paper
	});

	/**
	 * The bound every frame in this file has, for the same reason: scenes decode a few impossible
	 * coordinates, and one of them would otherwise blow the sheet up to a metre of empty paper.
	 */
	it("will not shrink a page by more than half, whatever a scene claims", async () => {
		const noise = stroke({
			points: [
				{ x: 0, y: 100, speed: 0, width: 8, direction: 0, pressure: 1 },
				{ x: 1e12, y: 100, speed: 0, width: 8, direction: 0, pressure: 1 },
			],
		});

		const bytes = await renderAnnotatedPdf(await makeSource(1), [
			{ sourceIndex: 0, annotations: pageWithStrokes([noise], { width: 1404, height: 1872 }) },
		]);

		// Capped at one page width of overhang, so the sheet is twice the page and the fit exactly a half.
		expect(pageFit((await decodePageContent(bytes)).ops).scale).toBeCloseTo(0.5, 3);
	});

	it("leaves a page whose ink stays on it exactly the size of its source page", async () => {
		const bytes = await renderAnnotatedPdf(await makeSource(1), [{ sourceIndex: 0, annotations: pageWithStrokes([stroke({})]) }]);

		expect((await PDFDocument.load(bytes)).getPage(0).getMediaBox()).toMatchObject({ x: 0, y: 0, width: A4.width, height: A4.height });
		// And is written out untouched: no transform at all, rather than one that multiplies by 1.
		expect(pageFit((await decodePageContent(bytes)).ops)).toEqual({ scale: 1, dx: 0, dy: 0 });
	});

	it("degrades an out-of-range source index to an annotations-only page instead of failing", async () => {
		const annotations = pageWithStrokes([stroke({})]);

		// One page's index points past the 1-page source; it must still render (strokes only), not throw.
		const bytes = await renderAnnotatedPdf(await makeSource(1), [{ sourceIndex: 5, annotations }]);

		expect((await PDFDocument.load(bytes)).getPageCount()).toBe(1);
	});
});
