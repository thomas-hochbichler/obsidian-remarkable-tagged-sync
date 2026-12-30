import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { pageOf, stroke as inkStroke } from "../tests/support/crossed-dot-page";
import { FORM, FORM_PAGE, WRITTEN } from "../tests/support/form-page";
import { inkBounds, type RasterImage, rasterizeFormInk, rasterizePage } from "./page-rasterizer";
import type { TemplateShape } from "./page-template";
import { parseRmV6, type RmPage } from "./rm-parser";

const FIXTURE_PATH = "./test-fixtures/rmv6/normal-a-stroke-2-layers.rm";

function loadFixturePage(): RmPage {
	const data = readFileSync(FIXTURE_PATH);
	return parseRmV6(new Uint8Array(data));
}

describe("rasterizePage", () => {
	it("falls back to the reMarkable device resolution for a page with no ink to size it by", () => {
		const emptyPage: RmPage = { formatVersion: 6, layers: [] };

		const image = rasterizePage(emptyPage);

		expect(image.width).toBe(1404);
		expect(image.height).toBe(1872);
		expect(image.pixels.length).toBe(1404 * 1872);
		expect(image.pixels.every((p) => p === 255)).toBe(true);
	});

	it("darkens pixels along a real stroke fixture", () => {
		const page = loadFixturePage();

		const image = rasterizePage(page);

		let darkCount = 0;
		for (const p of image.pixels) if (p < 255) darkCount++;
		expect(darkCount).toBeGreaterThan(0);
	});

	it("draws a single-point stroke (a tap) as a filled dot without throwing", () => {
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
							penType: 0,
							color: 0,
							brushSize: 4,
							points: [{ x: 100, y: 100, speed: 0, width: 0, direction: 0, pressure: 0 }],
						},
					],
				},
			],
		};

		const image = rasterizePage(tapPage);

		// The bitmap is sized to the ink, so the tap sits at its centre rather than at (100, 100).
		expect(image.pixels[Math.floor(image.height / 2) * image.width + Math.floor(image.width / 2)]).toBe(0);
	});

	/**
	 * Scene x is measured from the page midline, so the left half of every page is negative --
	 * against a bitmap anchored at (0, 0) all of it landed outside the image and was never
	 * transcribed, which is what reduced the transcripts to noise.
	 */
	it("keeps ink left of the page midline, where scene x is negative", () => {
		const leftOfMidline: RmPage = {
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
							penType: 0,
							color: 0,
							brushSize: 2,
							points: [
								{ x: -600, y: 300, speed: 0, width: 0, direction: 0, pressure: 0 },
								{ x: -400, y: 300, speed: 0, width: 0, direction: 0, pressure: 0 },
							],
						},
					],
				},
			],
		};

		const image = rasterizePage(leftOfMidline);

		expect(image.pixels.some((pixel) => pixel < 255)).toBe(true);
		expect(image.width).toBeGreaterThanOrEqual(200); // the full 200px-wide stroke, not a sliver
	});

	it("grows the bitmap by the padding on all four sides, carrying the ink along with it", () => {
		const page = loadFixturePage();
		const padding = 12;
		const plain = rasterizePage(page);

		const padded = rasterizePage(page, { paddingPx: padding });

		expect(padded.width).toBe(plain.width + 2 * padding);
		expect(padded.height).toBe(plain.height + 2 * padding);
		let darkCount = 0;
		for (let y = 0; y < plain.height; y++) {
			for (let x = 0; x < plain.width; x++) {
				const pixel = plain.pixels[y * plain.width + x];
				if (pixel === 255) continue;
				darkCount++;
				expect(padded.pixels[(y + padding) * padded.width + (x + padding)]).toBe(pixel);
			}
		}
		expect(darkCount).toBeGreaterThan(0);
	});

	/** A horizontal stroke of `width` quarter-pixels per point, drawn with the given pen and setting. */
	function horizontalStroke(penType: number, brushSize: number, width: number): RmPage {
		return {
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
							penType,
							color: 0,
							brushSize,
							points: [
								{ x: 0, y: 300, speed: 0, width, direction: 0, pressure: 0 },
								{ x: 100, y: 300, speed: 0, width, direction: 0, pressure: 0 },
							],
						},
					],
				},
			],
		};
	}

	/**
	 * `brushSize` is the tool's size setting (1/2/3), not a width -- drawing at it made every pen
	 * stroke 2x-9x too thin, and thin hairlines are what Vision misread and lost whole lines of.
	 */
	it("draws a pen stroke at the width the device recorded per point, not at its size setting", () => {
		const image = rasterizePage(horizontalStroke(15, 1, 32)); // 32 quarter-px = 8 px wide

		expect(image.height).toBeGreaterThanOrEqual(8);
		expect(image.height).toBeLessThanOrEqual(10); // the 8px band, plus the bounds' own rounding
	});

	/** The raster is 1-bit, so a highlighter at its true 30px would bury the words instead of marking them. */
	it("keeps a highlighter stroke at its size setting, where its true width would black out the line", () => {
		const image = rasterizePage(horizontalStroke(18, 1, 120)); // 120 quarter-px = 30 px if believed

		expect(image.height).toBeLessThanOrEqual(3);
	});

	it("clips strokes that fall outside the page bounds instead of throwing", () => {
		const outOfBoundsPage: RmPage = {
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
							penType: 0,
							color: 0,
							brushSize: 2,
							points: [
								{ x: -50, y: -50, speed: 0, width: 0, direction: 0, pressure: 0 },
								{ x: 5000, y: 5000, speed: 0, width: 0, direction: 0, pressure: 0 },
							],
						},
					],
				},
			],
		};

		expect(() => rasterizePage(outOfBoundsPage)).not.toThrow();

		// Gap G36: `not.toThrow()` was the whole assertion, so a rasteriser producing a 5050x5050
		// bitmap of nothing passed. `clampPoint` holds a coordinate to the page, so the ink box stays
		// the size of a page rather than the size of the numbers in the file.
		// The two points are 10 000 apart in each axis; `clampPoint` holds each to the page, so the
		// bitmap is the size of a page rather than the size of the numbers in the file.
		const image = rasterizePage(outOfBoundsPage);
		expect(image.width).toBeLessThan(10_000);
		expect(image.height).toBeLessThan(10_000);
		expect(image.pixels).toHaveLength(image.width * image.height);
	});

	it("draws the writing on a page scrolled far below the screen, where the clamp used to fold it onto the bottom edge", () => {
		// A notebook page scrolls, so its writing sits wherever the user scrolled to. The page this was
		// found on ran 7 267 px to its last stroke: everything past the page height plus the coordinate
		// margin (5 872 px) was pressed flat against the bitmap's last row and read back as nothing,
		// while the PDF in the same note drew it, because `inkCanvas` grows for exactly this page.
		const scrolledPage: RmPage = {
			formatVersion: 6,
			layers: [
				{
					id: "layer-1",
					name: null,
					strokes: [
						stroke("stroke-1", [
							{ x: -500, y: 200, speed: 0, width: 0, direction: 0, pressure: 0 },
							{ x: -400, y: 200, speed: 0, width: 0, direction: 0, pressure: 0 },
						]),
						stroke("stroke-2", [
							{ x: -500, y: 7200, speed: 0, width: 0, direction: 0, pressure: 0 },
							{ x: -400, y: 7200, speed: 0, width: 0, direction: 0, pressure: 0 },
						]),
					],
				},
			],
		};

		const image = rasterizePage(scrolledPage);

		const darkRows: number[] = [];
		for (let y = 0; y < image.height; y++) {
			for (let x = 0; x < image.width; x++) {
				if (image.pixels[y * image.width + x] < 255) {
					darkRows.push(y);
					break;
				}
			}
		}
		// The two lines stay 7 000 px apart, which is where they were written -- not 5 700, which is
		// where the ceiling was.
		expect(image.height).toBeGreaterThan(7_000);
		expect(Math.min(...darkRows)).toBeLessThan(100);
		expect(Math.max(...darkRows)).toBeGreaterThan(6_900);
	});
});

/** A pen stroke through the given points, at the device's default width. */
function stroke(id: string, points: RmPage["layers"][number]["strokes"][number]["points"]): RmPage["layers"][number]["strokes"][number] {
	return { layerId: "layer-1", id, timestamp: "0001", penType: 0, color: 0, brushSize: 2, points };
}

// Gap G36. `inkBounds` is exported because it is the frame anything reading an OCR result back has to
// work in -- an observation's box is normalised against this bitmap, so mapping one onto the scene
// means undoing exactly this box. Its own doc says an approximation of it makes every comparison
// silently wrong, and it had no direct test at all.
/** A one-stroke page through the given points, at the given brush size. */
function pageWith(points: RmPage["layers"][number]["strokes"][number]["points"], brushSize: number): RmPage {
	return {
		formatVersion: 6,
		layers: [
			{
				id: "layer-1",
				name: null,
				strokes: [{ layerId: "layer-1", id: "stroke-1", timestamp: "0001", penType: 0, color: 0, brushSize, points }],
			},
		],
	};
}

describe("rasterizePage with what the page's template prints", () => {
	/** The grey at a place of the page: the picture starts at the left edge of the screen, 160 px above the ink. */
	const at = (image: RasterImage, x: number, y: number) => image.pixels[(y - (600 - 160 - 1)) * image.width + x + 702];
	const drawn = (...shapes: TemplateShape[]) => rasterizePage({ ...WRITTEN, background: { widthPx: 1404, shapes } }, { background: true });
	const square = (left: number, top: number, size: number) => [[[left, top], [left + size, top], [left + size, top + size], [left, top + size], [left, top]].map(([x, y]) => ({ x, y }))];

	it("shows the whole width of the screen and a strip above and below the ink, printed box and writing where they stand", () => {
		const image = rasterizePage(FORM_PAGE, { background: true });

		expect([image.width, image.height]).toEqual([1404, 321]);
		// The box's left edge, its empty middle, and the line written right of it.
		expect([at(image, -600, 600), at(image, -580, 600), at(image, -400, 600)]).toEqual([0, 255, 0]);
	});

	it("draws nothing of it unless asked, so every other reader gets the picture it always got", () => {
		expect(rasterizePage(FORM_PAGE)).toEqual(rasterizePage(WRITTEN));
		expect(rasterizePage(WRITTEN, { background: true })).toEqual(rasterizePage(WRITTEN));
	});

	// The PDF draws the template of such a page, so the page has one; a reader would only see an empty form.
	it("draws nothing of it on a page without ink", () => {
		const shapes: TemplateShape[] = [{ kind: "path", lines: square(100, 600, 100), width: 1, stroke: 0, fill: 0 }];
		const image = rasterizePage({ ...WRITTEN, layers: [], background: { widthPx: 1404, shapes } }, { background: true });

		// Not `toEqual`: on a whole empty screen, comparing pixel by pixel takes seconds.
		expect(image.pixels.every((grey) => grey === 255)).toBe(true);
	});

	it("draws nothing of the lines, squares and dots of the tablet's own templates, which are there for the PDF", () => {
		expect(rasterizePage({ ...WRITTEN, background: { ...FORM_PAGE.background!, pattern: true } }, { background: true })).toEqual(rasterizePage(WRITTEN));
	});

	it("keeps the ink black over a filled area, and the darker of two printed lines", () => {
		const line = (grey: number): TemplateShape => ({ kind: "path", lines: [[{ x: 0, y: 650 }, { x: 100, y: 650 }]], width: 3, stroke: grey, fill: null });
		const image = drawn({ kind: "path", lines: square(-450, 550, 100), width: 1, stroke: null, fill: 200 }, line(0), line(225));

		expect([at(image, -400, 570), at(image, -400, 600), at(image, -455, 570)]).toEqual([200, 0, 255]);
		expect(at(image, 50, 650)).toBe(0);
	});

	// On five invented pages a dot grid cost the model 2 or 3 of 18 dates; lines and squares cost none.
	it("leaves out the dots of a dot grid, and keeps a small checkbox", () => {
		const image = drawn({ kind: "path", lines: square(0, 600, 4), width: 1, stroke: null, fill: 0 }, { kind: "path", lines: square(100, 600, 20), width: 2, stroke: 0, fill: null });

		expect([at(image, 2, 602), at(image, 100, 610)]).toEqual([255, 0]);
	});

	it("cuts what the template prints past the picture", () => {
		const image = drawn({ kind: "path", lines: square(-900, 0, 5000), width: 2, stroke: 0, fill: 200 }, { kind: "path", lines: square(0, 1500, 100), width: 2, stroke: 0, fill: null });

		expect([image.width, image.height]).toEqual([1404, 321]);
		expect([...new Set(image.pixels)].sort((a, b) => a - b)).toEqual([0, 200]);

		// A filled triangle that stands left of the picture in its first row, and reaches into it further down.
		const triangle = [[[-900, 430], [-900, 640], [-600, 640], [-900, 430]].map(([x, y]) => ({ x, y }))];
		const cut = drawn({ kind: "path", lines: triangle, width: 1, stroke: null, fill: 200 });
		expect([at(cut, 0, 439), at(cut, -700, 630), at(cut, -500, 630)]).toEqual([255, 200, 255]);
	});

	it("draws the template's words where they stand on the page", () => {
		// A canvas that comes back black all over, so the words' box shows.
		class Canvas {
			getContext() {
				return this;
			}
			measureText() {
				return { width: 50 };
			}
			fillText() {}
			getImageData(_x: number, _y: number, width: number, height: number) {
				return { data: new Uint8ClampedArray(width * height * 4).fill(255) };
			}
		}
		vi.stubGlobal("OffscreenCanvas", Canvas);
		const image = drawn({ kind: "text", text: "Tasks", x: 100, y: 700, size: 20, bold: true });
		vi.unstubAllGlobals();

		expect([at(image, 99, 690), at(image, 101, 690), at(image, 140, 690), at(image, 160, 690)]).toEqual([255, 0, 0, 255]);
	});
});

describe("inkBounds", () => {
	it("has nothing to bound on a page with no ink", () => {
		expect(inkBounds({ formatVersion: 6, layers: [] })).toBeNull();
		expect(inkBounds({ formatVersion: 6, layers: [{ id: "l", name: null, strokes: [] }] })).toBeNull();
	});

	it("boxes the ink, and opens the box by the widest stroke's own radius", () => {
		// The pad is not decoration: a stroke is drawn centred on its points, so a box drawn to the
		// points alone cuts half the ink off every edge.
		const page = pageWith([
			{ x: 100, y: 100, speed: 0, width: 0, direction: 0, pressure: 0 },
			{ x: 200, y: 100, speed: 0, width: 0, direction: 0, pressure: 0 },
		], 8);
		const bounds = inkBounds(page)!;

		expect(bounds.minX).toBeLessThan(100);
		expect(bounds.width).toBeGreaterThan(100);
	});

	it("never asks for a bitmap larger than a raster can be, whatever the file says", () => {
		// A corrupt coordinate is not hypothetical -- a `.rm` file is bytes off a device, and a single
		// wrong exponent asks for a bitmap of a billion pixels a side. The guard is what stands between
		// that and an allocation that takes the app down.
		const bounds = inkBounds(
			pageWith(
				[
					{ x: -1e9, y: -1e9, speed: 0, width: 0, direction: 0, pressure: 0 },
					{ x: 1e9, y: 1e9, speed: 0, width: 0, direction: 0, pressure: 0 },
				],
				2,
			),
		)!;

		expect(bounds.width).toBeLessThanOrEqual(6000);
		// Taller than it is wide, and deliberately: a page scrolls down and never sideways, so the
		// height carries `pdf-renderer`'s own ceiling for a self-sized sheet.
		expect(bounds.height).toBeLessThanOrEqual(20_000);
	});

	it("shows the ink of a PDF's form larger and with quiet space around it, a large page less so, and none as an empty page", () => {
		const ink = (width: number, height: number) => pageOf(inkStroke([100, 100], [100 + width, 100 + height]));
		const [small, tight] = [rasterizeFormInk(ink(400, 100)), rasterizePage(ink(400, 100))];
		expect(small.width - 200).toBeCloseTo(tight.width * 1.5, -1);
		expect(small.height - 200).toBeCloseTo(tight.height * 1.5, -1);
		// As many pixels as the largest page measured, and never smaller than drawn.
		const large = rasterizeFormInk(ink(1400, 1200));
		expect((large.width - 200) * (large.height - 200)).toBeCloseTo(2_000_000, -4);
		expect(rasterizeFormInk(ink(1500, 1900)).width).toBe(rasterizePage(ink(1500, 1900)).width + 200);
		expect(rasterizeFormInk(pageOf()).pixels.every((pixel) => pixel === 255)).toBe(true);
	});

	it("gives a single point a bitmap of at least one pixel, not of none", () => {
		// A tap has zero extent. Zero times zero is an image with no pixels, which every consumer of a
		// `RasterImage` would then divide by.
		const bounds = inkBounds(pageWith([{ x: 100, y: 100, speed: 0, width: 0, direction: 0, pressure: 0 }], 0))!;

		expect(bounds.width).toBeGreaterThanOrEqual(1);
		expect(bounds.height).toBeGreaterThanOrEqual(1);
	});
});
