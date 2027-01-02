// The printed checkboxes of a form, and which written line each one stands beside.
//
// The managed 8B reads every line of a checklist and still leaves out its boxes on about one page in four,
// all of them or only the open ones, however the page is shown (2026-12-29). The template says where the
// boxes are and the scene where the ink is, so the lines get their boxes back by geometry.

import { hashString } from "./note-builder";
import type { RmPage, RmPoint, RmStroke } from "./rm-parser";

interface Box {
	left: number;
	right: number;
	top: number;
	bottom: number;
}

/** A checkbox is about square and of this size, in device pixels. */
const MIN_BOX_PX = 12;
const MAX_BOX_PX = 90;
/** How much longer than its other side a checkbox may be. */
const SQUARE = 1.25;
/** A stroke smaller than this share of the ink's height is a dot, and says nothing about its line. */
const DOT = 0.5;
/** A stroke smaller than this, in device pixels, is no part of a line's ink: the dot of an i may lie nearer the line above. */
const INK_MIN_PX = 10;
/** How far ink may lie outside a box and still be the mark in it, in box sizes. */
const MARK_REACH = 0.25;
/** How far above or below a box its writing may stand when no other box is near, in box sizes. */
const LINE_REACH = 1;
/** The same for a small box, in device pixels. */
const LINE_REACH_PX = 32;
/** How far right of a box in another column its line may start, in box sizes and device pixels. */
const ACROSS = 3;
const ACROSS_PX = 100;

const heightOf = (box: Box): number => box.bottom - box.top;
const middleOf = (box: Box): number => (box.top + box.bottom) / 2;
const overlap = (a: Box, b: Box): boolean => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

function around(points: readonly { x: number; y: number }[]): Box {
	const box = { left: Infinity, right: -Infinity, top: Infinity, bottom: -Infinity };
	for (const { x, y } of points) {
		box.left = Math.min(box.left, x);
		box.right = Math.max(box.right, x);
		box.top = Math.min(box.top, y);
		box.bottom = Math.max(box.bottom, y);
	}
	return box;
}

/** The point half of a stroke's points lie before, each way: a long tail does not move it. */
function centreOf(points: readonly RmPoint[]): { x: number; y: number } {
	const middle = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
	return { x: middle(points.map(({ x }) => x)), y: middle(points.map(({ y }) => y)) };
}

/** The checkboxes, round ones too, that the page prints. */
function checkboxes({ shapes }: NonNullable<RmPage["background"]>): Box[] {
	const boxes: Box[] = [];
	for (const shape of shapes) {
		if (shape.kind !== "path") continue;
		for (const line of shape.lines) {
			const [first, last] = [line[0], line[line.length - 1]];
			if (line.length < 4 || Math.hypot(first.x - last.x, first.y - last.y) > 1) continue;
			const box = around(line);
			const [short, long] = [box.right - box.left, heightOf(box)].sort((a, b) => a - b);
			if (short < MIN_BOX_PX || long > MAX_BOX_PX || long > SQUARE * short) continue;
			// A box drawn with two lines is one.
			if (!boxes.some((other) => overlap(box, other))) boxes.push(box);
		}
	}
	return boxes;
}

/** A handwritten line of a form. */
export interface WrittenRow {
	/** Whether the printed checkbox before the line holds ink; null for a line without one. */
	readonly ticked: boolean | null;
	/**
	 * A hash of the pen strokes of the line, without the mark in its box: the same as long as nobody
	 * writes on the line or erases from it, whatever a reader makes of it. Null for a line without a box,
	 * as nothing says which strokes are its own.
	 */
	readonly ink: string | null;
}

/** {@link writtenRows}, as far as the boxes go. */
export function writtenBoxes(page: RmPage, whole: RmPage = page): (boolean | null)[] | null {
	return writtenRows(page, whole)?.map(({ ticked }) => ticked) ?? null;
}

/**
 * The handwritten lines of a page, from the top, each with the printed checkbox before it. Null for the
 * page when that cannot be told: no box with writing beside it, lines side by side, or squares that are
 * written in.
 *
 * `page` may hold one field of a form. Its boxes may stand in a narrow column of their own, which is then
 * another field, so both the boxes and the marks in them are looked for on the `whole` page.
 */
export function writtenRows(page: RmPage, whole: RmPage = page): WrittenRow[] | null {
	const background = page.background;
	if (background === undefined || background.pattern === true) return null;
	const boxes = checkboxes(background);
	if (boxes.length === 0) return null;

	const holdsInk = new Set<Box>();
	const writing: { stroke: RmStroke; box: Box; x: number; y: number }[] = [];
	for (const stroke of page.layers.flatMap((layer) => layer.strokes)) {
		if (stroke.points.length === 0) continue;
		const { x, y } = centreOf(stroke.points);
		if (markedBox(stroke, boxes) === undefined) writing.push({ stroke, box: around(stroke.points), x, y });
	}
	for (const stroke of whole.layers.flatMap((layer) => layer.strokes)) {
		const marked = stroke.points.length === 0 ? undefined : markedBox(stroke, boxes);
		if (marked !== undefined) holdsInk.add(marked);
	}
	const heights = writing.map(({ box }) => heightOf(box)).sort((a, b) => a - b);
	const height = heights[Math.floor(heights.length * 0.75)] ?? 0;

	const column = background.column;
	const start = Math.min(...writing.map(({ box }) => box.left));
	const isBeside = (other: Box): boolean => other.right <= start && start - other.right <= Math.max(ACROSS * heightOf(other), ACROSS_PX);
	const reachable = (other: Box): boolean => column === undefined || (other.left >= column.left && other.right <= column.right) || (other.right <= column.left && isBeside(other));
	const lines = new Map<Box, Box>();
	const loose: Box[] = [];
	const add = (line: Box | undefined, box: Box): Box => (line === undefined ? { ...box } : around([line, box].flatMap(({ left, right, top, bottom }) => [{ x: left, y: top }, { x: right, y: bottom }])));
	const sizeOf = (box: Box): number => Math.max(box.right - box.left, heightOf(box));
	const inks = new Map<Box, string[]>();
	for (const { stroke, box, x, y } of writing) {
		const near = boxes
			.filter((other) => reachable(other) && other.right <= x && Math.abs(middleOf(other) - y) <= reachOf(other, boxes))
			.sort((a, b) => Math.abs(middleOf(a) - y) - Math.abs(middleOf(b) - y) || b.right - a.right)[0];
		// By a size of its own, as the height of the ink moves with every line that is added to the page.
		if (near !== undefined && sizeOf(box) >= INK_MIN_PX) inks.set(near, [...(inks.get(near) ?? []), stroke.points.map((point) => `${point.x},${point.y}`).join(" ")]);
		if (sizeOf(box) < DOT * height) continue;
		if (near === undefined) loose.push(box);
		else lines.set(near, add(lines.get(near), box));
	}
	if (lines.size === 0) return null;
	// Writing over a box that is not its own, as over the squares of a grid.
	if ([...lines].some(([own, line]) => boxes.some((box) => box.left > own.right && overlap(line, box)))) return null;

	const inkOf = (box: Box): string | null => {
		const strokes = inks.get(box);
		return strokes === undefined ? null : hashString(strokes.sort().join("\n"));
	};
	const rows: (WrittenRow & { top: number; bottom: number })[] = [...lines.keys()].map((box) => ({ top: box.top, bottom: box.bottom, ticked: holdsInk.has(box), ink: inkOf(box) }));
	for (const box of loose.sort((a, b) => middleOf(a) - middleOf(b))) {
		const y = middleOf(box);
		const same = rows.find((row) => y > row.top && y < row.bottom);
		if (same === undefined) rows.push({ top: box.top, bottom: box.bottom, ticked: null, ink: null });
		else if (same.ticked !== null) return null;
	}
	rows.sort((a, b) => a.top - b.top);
	const sideBySide = rows.some((row, i) => i > 0 && (row.top + row.bottom) / 2 < rows[i - 1].bottom);
	return sideBySide ? null : rows.map(({ ticked, ink }) => ({ ticked, ink }));
}

function markedBox(stroke: RmStroke, boxes: readonly Box[]): Box | undefined {
	const { x, y } = centreOf(stroke.points);
	return boxes.find((box) => {
		const reach = MARK_REACH * heightOf(box);
		return x > box.left - reach && x < box.right + reach && y > box.top - reach && y < box.bottom + reach;
	});
}

/** The strokes of a form's page that are marks in a checkbox it prints: no writing of their own. */
export function boxMarks(page: RmPage, form: NonNullable<RmPage["background"]>): Set<RmStroke> {
	const boxes = checkboxes(form);
	return new Set(page.layers.flatMap((layer) => layer.strokes).filter((stroke) => stroke.points.length > 0 && markedBox(stroke, boxes) !== undefined));
}

/** How far from a box's middle its line may stand: halfway to the next box below or above it. */
function reachOf(box: Box, boxes: readonly Box[]): number {
	const size = heightOf(box);
	const steps = boxes.filter((other) => other !== box && Math.abs(other.left - box.left) < size).map((other) => Math.abs(middleOf(other) - middleOf(box)));
	return Math.min(Math.max(LINE_REACH * size, LINE_REACH_PX), ...steps.map((step) => step / 2));
}

const EMPTY = /^\s*(?:(?:- \[ ?\]|☐)\s*)?$/u;
/** Whether a transcript's line holds nothing that was written: a blank one, or an empty box alone. */
export const isEmptyLine = (line: string): boolean => EMPTY.test(line);
/** A line that starts with a box or a sign: it is left as the reader wrote it. */
const SIGNED = /^\s*(?:- \[|[Xx×]\s|[^\p{L}\p{N}\s-]+\s|[•○@#!?*><—✓✔☐☑])/u;

/**
 * A reader's answer with the box each line was written beside, where the reader left it out. `rows` as
 * {@link writtenBoxes} gives them; unchanged when the answer has another number of lines.
 */
export function withPrintedBoxes(answer: string, rows: readonly (boolean | null)[]): string {
	const lines = answer.split("\n");
	if (lines.filter((line) => !EMPTY.test(line)).length !== rows.length) return answer;
	let at = 0;
	return lines
		.map((line) => {
			if (EMPTY.test(line)) return line;
			const ticked = rows[at++];
			return ticked === null || SIGNED.test(line) ? line : `- [${ticked ? "x" : " "}] ${line.replace(/^\s*(?:-\s+)?/u, "")}`;
		})
		.join("\n");
}
