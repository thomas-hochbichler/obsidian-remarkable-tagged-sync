// A reMarkable template turned into the shapes it prints on a page.
//
// A template installed from Methods, or made by the user, lies in the account as `<id>.template`: JSON
// with three kinds of item (`group`, `path`, `text`), and numbers that may be expressions over the size
// of the screen (`template-expr.ts`). This reads all of it, so a form needs no rule of its own here.

import { evaluateExpression, type ExprScope, TemplateError } from "./template-expr";

export interface TemplatePoint {
	x: number;
	y: number;
}

/**
 * One printed thing, in the frame a page's ink is in: x from the midline, y from the top, device pixels.
 * Colours are greys, 0 black to 255 white, as in `RasterImage`; null is not painted.
 */
export type TemplateShape =
	| { kind: "path"; lines: TemplatePoint[][]; width: number; stroke: number | null; fill: number | null }
	/** `y` is the line the letters stand on, as the tablet draws it. */
	| { kind: "text"; text: string; x: number; y: number; size: number; bold: boolean };

/** The screen a template is laid out for, and how far down a scrolled page reaches. */
export interface TemplateCanvas {
	widthPx: number;
	heightPx: number;
	/** The bottom of what is drawn: a pattern that repeats downwards goes on to it. At least `heightPx`. */
	bottomPx: number;
}

/** How wide a text is drawn, for templates that centre a label (`textWidth`). */
export type MeasureText = (text: string, size: number, bold: boolean) => number;

/**
 * What the tablet draws a line without a width of its own as: a pale hairline, where a line with a width
 * is black. Read off the tablet's own export of a Methods template (2026-12-29).
 */
const HAIRLINE = { width: 1, grey: 225 };

/** A template asking for more than this is broken, or would take a page's time to draw. */
const MAX_SHAPES = 20000;

/** How many straight pieces a curve is drawn as. */
const CURVE_STEPS = 12;

type Json = Record<string, unknown>;

function record(value: unknown, what: string): Json {
	if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TemplateError(`${what} is not an object`);
	return value as Json;
}

function list(value: unknown, what: string): unknown[] {
	if (!Array.isArray(value)) throw new TemplateError(`${what} is not a list`);
	return value;
}

function numberOf(value: unknown, scope: ExprScope): number {
	const result = typeof value === "string" ? evaluateExpression(value, scope) : value;
	if (typeof result !== "number" || !Number.isFinite(result)) throw new TemplateError(`${JSON.stringify(value)} is not a number`);
	return result;
}

/** `#rrggbb` or `#rrggbbaa` as a grey; null when it is see-through. Black for anything else. */
function greyOf(colour: unknown): number | null {
	const match = typeof colour === "string" ? /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})?$/i.exec(colour) : null;
	if (match === null) return 0;
	if (match[4] === "00") return null;
	const [r, g, b] = match.slice(1, 4).map((part) => parseInt(part, 16));
	return Math.round(0.299 * r + 0.587 * g + 0.114 * b);
}

/** The first and last tile of a repeated group along one axis, whose first tile starts at `start`. */
function tiles(repeat: unknown, start: number, size: number, end: number, scope: ExprScope): [number, number] {
	if (repeat === undefined || repeat === 0) return [0, 0];
	const back = repeat === "up" || repeat === "left" || repeat === "infinite";
	const on = repeat === "down" || repeat === "right" || repeat === "infinite";
	if (!back && !on) return [0, Math.round(numberOf(repeat, scope)) - 1];
	if (size <= 0) throw new TemplateError("a repeated group has no size");
	return [back ? Math.floor(-start / size) : 0, on ? Math.ceil((end - start) / size) - 1 : 0];
}

function curve(from: TemplatePoint, a: TemplatePoint, b: TemplatePoint, to: TemplatePoint): TemplatePoint[] {
	return Array.from({ length: CURVE_STEPS }, (_, i) => {
		const t = (i + 1) / CURVE_STEPS;
		const u = 1 - t;
		const at = (p: number, q: number, r: number, s: number) => u * u * u * p + 3 * u * u * t * q + 3 * u * t * t * r + t * t * t * s;
		return { x: at(from.x, a.x, b.x, to.x), y: at(from.y, a.y, b.y, to.y) };
	});
}

/** A path's `data`: M, L, C and Z with their coordinates, moved to where its group stands. */
function pathLines(data: unknown[], origin: TemplatePoint, scope: ExprScope): TemplatePoint[][] {
	const lines: TemplatePoint[][] = [];
	let at = 0;
	const point = (): TemplatePoint => {
		const [x, y] = [numberOf(data[at], scope), numberOf(data[at + 1], scope)];
		at += 2;
		return { x: origin.x + x, y: origin.y + y };
	};
	while (at < data.length) {
		const command = data[at++];
		const line = lines[lines.length - 1];
		if (command === "M") lines.push([point()]);
		else if (line === undefined) throw new TemplateError("a path does not start with M");
		else if (command === "L") line.push(point());
		else if (command === "C") line.push(...curve(line[line.length - 1], point(), point(), point()));
		else if (command === "Z") line.push(line[0]);
		else throw new TemplateError(`unknown path command ${JSON.stringify(command)}`);
	}
	return lines;
}

/**
 * Every shape a template prints on a screen of the given size.
 *
 * Throws {@link TemplateError} for a template it cannot read in full: half a form is worse than none, as
 * nobody could tell what is missing from it.
 */
export function templateShapes(template: unknown, canvas: TemplateCanvas, measure: MeasureText): TemplateShape[] {
	const { constants, items } = record(template, "the template");
	const scope: Record<string, number> = {
		templateWidth: canvas.widthPx,
		templateHeight: canvas.heightPx,
		paperOriginX: canvas.widthPx / 2 - canvas.heightPx / 2,
		paperOriginY: 0,
		parentWidth: canvas.widthPx,
		parentHeight: canvas.heightPx,
	};
	// In order: a constant may use the ones before it.
	for (const constant of constants === undefined ? [] : list(constants, "constants")) {
		for (const [name, value] of Object.entries(record(constant, "a constant"))) scope[name] = numberOf(value, scope);
	}

	const shapes: TemplateShape[] = [];
	const add = (shape: TemplateShape) => {
		if (shapes.push(shape) > MAX_SHAPES) throw new TemplateError("too many shapes");
	};
	const draw = (value: unknown, origin: TemplatePoint, within: ExprScope): void => {
		const item = record(value, "an item");
		if (item.visible !== undefined && item.visible !== true && (item.visible === false || numberOf(item.visible, within) === 0)) return;
		if (item.type === "group") {
			const box = record(item.boundingBox, "a group's box");
			const [x, y, width, height] = [box.x, box.y, box.width, box.height].map((edge) => numberOf(edge, within));
			const repeat = item.repeat === undefined ? {} : record(item.repeat, "a group's repeat");
			const [left, top] = [origin.x + x, origin.y + y];
			const [firstRow, lastRow] = tiles(repeat.rows, top, height, canvas.bottomPx, within);
			const [firstColumn, lastColumn] = tiles(repeat.columns, left, width, canvas.widthPx, within);
			const inside = { ...within, parentWidth: width, parentHeight: height };
			const children = list(item.children, "a group's children");
			if ((lastRow - firstRow + 1) * (lastColumn - firstColumn + 1) > MAX_SHAPES) throw new TemplateError("too many tiles");
			for (let row = firstRow; row <= lastRow; row++) {
				for (let column = firstColumn; column <= lastColumn; column++) {
					for (const child of children) draw(child, { x: left + column * width, y: top + row * height }, inside);
				}
			}
		} else if (item.type === "path") {
			const fill = item.fillColor === undefined ? null : greyOf(item.fillColor);
			const plain = item.strokeWidth === undefined && item.strokeColor === undefined;
			add({
				kind: "path",
				lines: pathLines(list(item.data, "a path's data"), origin, within),
				width: item.strokeWidth === undefined ? HAIRLINE.width : numberOf(item.strokeWidth, within),
				stroke: !plain ? greyOf(item.strokeColor) : item.fillColor === undefined ? HAIRLINE.grey : null,
				fill,
			});
		} else if (item.type === "text") {
			const text = String(item.text);
			const bold = item.bold === true;
			const size = numberOf(item.fontSize, within);
			const position = record(item.position, "a text's position");
			const placed = { ...within, textWidth: measure(text, size, bold) };
			add({ kind: "text", text, x: origin.x + numberOf(position.x, placed), y: origin.y + numberOf(position.y, placed), size, bold });
		} else {
			throw new TemplateError(`unknown item ${JSON.stringify(item.type)}`);
		}
	};
	for (const item of list(items, "items")) draw(item, { x: 0, y: 0 }, scope);

	// From the template's left edge to the midline ink is measured from.
	const shift = canvas.widthPx / 2;
	return shapes.map((shape) =>
		shape.kind === "text" ? { ...shape, x: shape.x - shift } : { ...shape, lines: shape.lines.map((line) => line.map(({ x, y }) => ({ x: x - shift, y }))) },
	);
}
