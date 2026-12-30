import { isHighlighterOrShader } from "./pdf-renderer";
import type { TemplatePoint } from "./page-template";
import { drawText } from "./printed-text";
import type { PageBackground, RmPage, RmPoint, RmStroke } from "./rm-parser";

// The reMarkable 1/2 device canvas, used only to size the bitmap for a page with no ink on it --
// every other page is sized to its own ink (see `inkBounds`). Rasterizing in device px directly,
// no pt conversion needed for OCR input.
const PAGE_WIDTH_PX = 1404;
const PAGE_HEIGHT_PX = 1872;
/**
 * Bounds the bitmap a corrupt coordinate can ask for, well past any real page's ink.
 *
 * Two ceilings and not one, because the two axes are not the same shape of thing. A page is never
 * wider than the device screen -- there is no sideways scrolling -- while a notebook page *is*
 * scrolled taller than a screen as a matter of course, and `pdf-renderer.ts` has grown its sheet to
 * `MAX_CANVAS_PX` for exactly that since the page it draws would otherwise lose more than half its
 * height. This is the same ceiling on the OCR side of the same page.
 */
const MAX_RASTER_WIDTH_PX = 6000;
const MAX_RASTER_HEIGHT_PX = 20000;
const DEFAULT_STROKE_WIDTH_PX = 2;
const MAX_STROKE_RADIUS_PX = 50; // caps a corrupt/outlier width value from blowing up fillDisc's cost
/** The unit the device records a point's drawn width in -- quarter-pixels, as `pdf-renderer.ts` reads it. */
const POINT_WIDTH_PER_PX = 4;
// Generous margin beyond the page for a stroke's legitimate off-page tail, while bounding the
// distance/step-count blowup that occurs on corrupt point data (observed: coordinates ~1e38).
const COORDINATE_MARGIN_PX = 4000;
/**
 * How far down a page's ink may reach before it is read as corrupt data rather than as writing.
 *
 * Against the page height plus the margin above -- 5 872 px -- it is not a guard at all but a crop:
 * a notebook page scrolls, and a scrolled page's writing sits wherever the user scrolled to. A page
 * of five notes measured 7 267 px to its last stroke, so the two lowest were folded flat onto the
 * bitmap's bottom edge and read back as nothing, while the PDF beside them in the same note drew
 * them correctly -- `inkCanvas` had already been given the same page and grown for it.
 */
const MAX_SCENE_Y_PX = MAX_RASTER_HEIGHT_PX;

/** The scene box a page's bitmap covers: its top-left corner in scene coordinates, and its size in px. */
export interface InkBounds {
	minX: number;
	minY: number;
	width: number;
	height: number;
}

export interface RasterImage {
	width: number;
	height: number;
	/** One byte per pixel, row-major, top-down. 0 = black, 255 = white. */
	pixels: Uint8Array;
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(Math.max(value, min), max);
}

/** Clamps a point's coordinates to a bounded margin around the page, guarding against corrupt/outlier point data. */
function clampPoint(point: RmPoint): { x: number; y: number } {
	return {
		x: clamp(point.x, -COORDINATE_MARGIN_PX, PAGE_WIDTH_PX + COORDINATE_MARGIN_PX),
		y: clamp(point.y, -COORDINATE_MARGIN_PX, MAX_SCENE_Y_PX),
	};
}

/** The radius a stroke falls back to when its points record no width of their own. */
function fallbackRadiusPx(stroke: RmStroke): number {
	const width = stroke.brushSize > 0 ? stroke.brushSize : DEFAULT_STROKE_WIDTH_PX;
	return clamp(width / 2, 0.5, MAX_STROKE_RADIUS_PX);
}

/**
 * The radius to draw one point of a stroke at.
 *
 * `brushSize` is the tool's size *setting* (1/2/3 = schmal/mittel/breit), not a width. Reading it as
 * a pixel diameter drew every pen stroke 2x-9x too thin, which cost 5.0 CER points and 6.4 points of
 * line recall over the ground-truth corpus. The device records the width it actually drew on each
 * point, in quarter-pixels, and it varies along a stroke -- keeping that variation is worth a further
 * 3.3 CER points, so the pressure taper is signal here, not noise.
 *
 * Translucent tools keep `brushSize`, deliberately: this raster is 1-bit, and a highlighter drawn at
 * its true 30 px in solid black would bury the words it marks. Their thin strikethrough measures
 * harmless -- dropping those strokes scores worse than leaving them.
 */
function pointRadiusPx(stroke: RmStroke, point: RmPoint): number {
	if (isHighlighterOrShader(stroke.penType) || !(point.width > 0)) return fallbackRadiusPx(stroke);
	return clamp(point.width / (2 * POINT_WIDTH_PER_PX), 0.5, MAX_STROKE_RADIUS_PX);
}

/** The widest radius a stroke is drawn at, which is what the bitmap has to be padded by. */
function maxStrokeRadiusPx(stroke: RmStroke): number {
	let radius = 0;
	for (const point of stroke.points) radius = Math.max(radius, pointRadiusPx(stroke, point));
	return radius > 0 ? radius : fallbackRadiusPx(stroke);
}

/** Fills a filled disc of the given radius, clipped to the image bounds. */
function fillDisc(image: RasterImage, cx: number, cy: number, radius: number, grey = 0): void {
	const minX = Math.max(0, Math.floor(cx - radius));
	const maxX = Math.min(image.width - 1, Math.ceil(cx + radius));
	const minY = Math.max(0, Math.floor(cy - radius));
	const maxY = Math.min(image.height - 1, Math.ceil(cy + radius));
	const radiusSq = radius * radius;

	for (let y = minY; y <= maxY; y++) {
		for (let x = minX; x <= maxX; x++) {
			const dx = x - cx;
			const dy = y - cy;
			const at = y * image.width + x;
			if (dx * dx + dy * dy <= radiusSq) image.pixels[at] = Math.min(image.pixels[at], grey);
		}
	}
}

/** Draws a thick line as a row of discs, dense enough to leave no gaps. */
function drawSegment(image: RasterImage, from: TemplatePoint, to: TemplatePoint, radius: number, grey = 0): void {
	const steps = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / radius));
	for (let step = 0; step <= steps; step++) {
		const t = step / steps;
		fillDisc(image, from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t, radius, grey);
	}
}

/** Fills the area inside a path's lines, row by row: a pixel is inside when an odd number of edges lie left of it. */
function fillArea(image: RasterImage, lines: readonly TemplatePoint[][], grey: number): void {
	const edges = lines.flatMap((line) => line.map((from, i) => [from, line[(i + 1) % line.length]] as const));
	const ys = lines.flat().map((point) => point.y);
	for (let y = Math.max(0, Math.floor(Math.min(...ys))); y <= Math.min(image.height - 1, Math.ceil(Math.max(...ys))); y++) {
		const middle = y + 0.5;
		const crossings = edges
			.filter(([a, b]) => a.y <= middle !== b.y <= middle)
			.map(([a, b]) => a.x + ((middle - a.y) / (b.y - a.y)) * (b.x - a.x))
			.sort((a, b) => a - b);
		for (let i = 0; i + 1 < crossings.length; i += 2) {
			const [from, to] = [Math.max(0, Math.round(crossings[i])), Math.min(image.width, Math.round(crossings[i + 1]))];
			if (from < to) image.pixels.fill(grey, y * image.width + from, y * image.width + to);
		}
	}
}

/**
 * Printed areas up to this size are the dots of a dot grid, and are left out. A model reads them as full
 * stops and colons: on five invented pages (2026-12-29, Qwen3-VL-8B) dots cost 2 or 3 of 18 dates, where
 * lines and squares cost none.
 */
const DOT_MAX_PX = 8;

/** Draws what a page's template prints, before the ink goes over it. */
function drawBackground(image: RasterImage, background: PageBackground, offsetX: number, offsetY: number): void {
	for (const shape of background.shapes) {
		if (shape.kind === "text") {
			drawText(image, shape.text, shape.x - offsetX, shape.y - offsetY, shape.size, shape.bold);
			continue;
		}
		const lines = shape.lines.map((line) => line.map(({ x, y }) => ({ x: x - offsetX, y: y - offsetY })));
		const [xs, ys] = [lines.flat().map((point) => point.x), lines.flat().map((point) => point.y)];
		const [left, right, top, bottom] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
		if (Math.max(right - left, bottom - top) <= DOT_MAX_PX) continue;
		// Off the image: a page is cut to its ink, and its template goes on past that.
		if (right < 0 || left > image.width || bottom < 0 || top > image.height) continue;
		if (shape.fill !== null) fillArea(image, lines, shape.fill);
		if (shape.stroke === null) continue;
		const radius = clamp(shape.width / 2, 0.5, MAX_STROKE_RADIUS_PX);
		for (const line of lines) for (let i = 1; i < line.length; i++) drawSegment(image, line[i - 1], line[i], radius, shape.stroke);
	}
}

/** Draws one stroke, with the scene-to-bitmap offset (the ink box's origin) applied to every point. */
function drawStroke(image: RasterImage, stroke: RmStroke, offsetX: number, offsetY: number): void {
	const at = (point: RmPoint) => {
		const { x, y } = clampPoint(point);
		return { x: x - offsetX, y: y - offsetY };
	};

	if (stroke.points.length === 1) {
		const point = at(stroke.points[0]);
		fillDisc(image, point.x, point.y, pointRadiusPx(stroke, stroke.points[0]));
		return;
	}

	for (let i = 1; i < stroke.points.length; i++) {
		const from = at(stroke.points[i - 1]);
		const to = at(stroke.points[i]);
		// One radius per segment, the wider of its two ends. Tapering the radius along the segment
		// instead is what the ink really does, and it measures 0.7 CER points *worse* -- a stroke
		// thinned towards a point loses the letter's corner, which is exactly where a reader is.
		const radius = Math.max(pointRadiusPx(stroke, stroke.points[i - 1]), pointRadiusPx(stroke, stroke.points[i]));
		drawSegment(image, from, to, radius);
	}
}

/**
 * The box the page's ink actually occupies, padded by the widest stroke's radius so no mark is
 * shaved off at an edge. Sizing the bitmap to this rather than to the device screen is what keeps
 * a scene's coordinate frame out of the rasterizer: scene x is measured from the page midline and
 * so is negative across the whole left half of a page, and a PDF-backed page's ink is measured
 * against the source page, which is larger than any screen -- against a fixed screen-sized bitmap
 * anchored at (0,0), both simply fall outside it and are never transcribed.
 *
 * Exported because it is also the frame anything reading an OCR result back has to work in: an
 * observation's box is normalised against this bitmap, so mapping one onto the scene means undoing
 * exactly this box -- an approximation of it makes every comparison silently wrong.
 */
export function inkBounds(page: RmPage): InkBounds | null {
	let minX = Number.POSITIVE_INFINITY;
	let minY = Number.POSITIVE_INFINITY;
	let maxX = Number.NEGATIVE_INFINITY;
	let maxY = Number.NEGATIVE_INFINITY;
	let pad = 0;

	for (const layer of page.layers) {
		for (const stroke of layer.strokes) {
			pad = Math.max(pad, maxStrokeRadiusPx(stroke));
			for (const point of stroke.points) {
				const { x, y } = clampPoint(point);
				minX = Math.min(minX, x);
				minY = Math.min(minY, y);
				maxX = Math.max(maxX, x);
				maxY = Math.max(maxY, y);
			}
		}
	}
	if (minX > maxX) return null;

	return {
		minX: minX - pad,
		minY: minY - pad,
		width: Math.min(Math.ceil(maxX - minX + 2 * pad) || 1, MAX_RASTER_WIDTH_PX),
		height: Math.min(Math.ceil(maxY - minY + 2 * pad) || 1, MAX_RASTER_HEIGHT_PX),
	};
}

/**
 * How far above and below its ink a page with a template is shown: enough for the heading over the first
 * line. The empty rest of the form would only make the writing smaller, as models shrink a big image.
 */
const FORM_MARGIN_PX = 160;

/** The box a page with a template is shown in: the width of the screen, or of the one field shown, and the height its ink takes. */
function formBounds(ink: InkBounds, background: PageBackground): InkBounds {
	const { left, right } = background.column ?? { left: -background.widthPx / 2, right: background.widthPx / 2 };
	const minX = Math.min(ink.minX, left);
	const minY = Math.min(ink.minY, Math.max(0, ink.minY - FORM_MARGIN_PX));
	return {
		minX,
		minY,
		width: Math.min(Math.ceil(Math.max(ink.minX + ink.width, right) - minX), MAX_RASTER_WIDTH_PX),
		height: Math.min(Math.ceil(ink.minY + ink.height + FORM_MARGIN_PX - minY), MAX_RASTER_HEIGHT_PX),
	};
}

/**
 * What a reader is shown of a page's template: nothing on a page without ink, where there is nothing to
 * read beside a box, and nothing of the tablet's own lines, squares and dots. In the measurement the lines
 * found no task more, and the dots cost dates. The PDF draws the template in both cases. Nothing of what a
 * PDF prints either (`PageBackground.unshown`).
 */
export function readableBackground(page: RmPage): PageBackground | undefined {
	return page.background?.pattern !== true && page.background?.unshown !== true && page.layers.some((layer) => layer.strokes.length > 0) ? page.background : undefined;
}

/** How much larger the ink of a PDF's form is shown, and the quiet space around it. */
const FORM_INK_ZOOM = 1.5;
const FORM_INK_PADDING_PX = 100;
/** The pixels its ink may take when shown larger: about those of the largest page measured. */
const FORM_INK_AREA_PX = 2_000_000;

/**
 * The ink of a PDF page read for Actions, or of one field of its form, as a reader is shown it. The writing is
 * small there, and often a few words cut close. Measured on 2026-12-30 with the managed 8B on 50 filled-in
 * planner pages: 10.2 % of the letters wrong cut close, 7.1 % with the space, 5.5 % larger too. On 60 pages
 * with one note in the margin: 20.2 %, 11.6 % and 7.3 %.
 */
export function rasterizePdfInk(page: RmPage): RasterImage {
	const ink = inkBounds(page);
	const zoom = ink === null ? 1 : clamp(Math.sqrt(FORM_INK_AREA_PX / (ink.width * ink.height)), 1, FORM_INK_ZOOM);
	const larger = ({ x, y, width, ...point }: RmPoint): RmPoint => ({ ...point, x: x * zoom, y: y * zoom, width: width * zoom });
	const layers = page.layers.map((layer) => ({ ...layer, strokes: layer.strokes.map((stroke) => ({ ...stroke, points: stroke.points.map(larger) })) }));
	return rasterizePage({ ...page, layers }, { paddingPx: FORM_INK_PADDING_PX });
}

/**
 * Rasterizes a parsed `.rm` scene into a white-background grayscale bitmap, for OCR backends that
 * need a page image (the Vision and LLM-vision backends).
 *
 * `paddingPx` widens the bitmap on all four sides beyond the ink box. A margin-note crop is produced
 * by handing this a scene holding one cluster's strokes only, and OCR reads a few words far better
 * with quiet space around them than with the ink touching the image edge.
 *
 * `background` draws what the page's template prints under the ink, where the page has one.
 */
export function rasterizePage(page: RmPage, options?: { paddingPx?: number; background?: boolean }): RasterImage {
	const padding = Math.max(0, Math.round(options?.paddingPx ?? 0));
	const background = options?.background === true ? readableBackground(page) : undefined;
	const ink = inkBounds(page);
	const bounds = ink !== null && background !== undefined ? formBounds(ink, background) : ink;
	const width = (bounds?.width ?? PAGE_WIDTH_PX) + 2 * padding;
	const height = (bounds?.height ?? PAGE_HEIGHT_PX) + 2 * padding;
	const image: RasterImage = { width, height, pixels: new Uint8Array(width * height).fill(255) };
	const [offsetX, offsetY] = [(bounds?.minX ?? 0) - padding, (bounds?.minY ?? 0) - padding];
	if (background !== undefined) drawBackground(image, background, offsetX, offsetY);

	for (const layer of page.layers) for (const stroke of layer.strokes) drawStroke(image, stroke, offsetX, offsetY);

	return image;
}
