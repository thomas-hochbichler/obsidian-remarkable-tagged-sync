// The dot under a cross, left out of the image a page is read from for Actions.
//
// In a bullet journal a done task is a cross drawn over the open task's dot. On a real page the managed
// Qwen3-VL-8B read that blot as a list dash under every prompt wording tried, and as X once the dot was
// gone (Actions spec, measurement gate). The pen strokes say for certain that both are there.

import type { RmPage, RmPoint, RmStroke } from "./rm-parser";

interface Shape {
	points: readonly RmPoint[];
	left: number;
	right: number;
	top: number;
	bottom: number;
	/** The longer side of the box around it. */
	size: number;
}

function shapeOf(points: readonly RmPoint[]): Shape {
	const xs = points.map((point) => point.x);
	const ys = points.map((point) => point.y);
	const [left, right, top, bottom] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
	return { points, left, right, top, bottom, size: Math.max(right - left, bottom - top) };
}

/** Whether a stroke is a line rather than a curve: hardly longer than the way from its start to its end. */
function isLine({ points }: Shape): boolean {
	const end = points[points.length - 1];
	const length = points.slice(1).reduce((sum, point, i) => sum + Math.hypot(point.x - points[i].x, point.y - points[i].y), 0);
	return length <= 1.25 * Math.hypot(end.x - points[0].x, end.y - points[0].y);
}

// How far from either end of a line the other one must cross it, as a share of its length: a tick and an
// arrow meet at the ends.
const END = 0.15;

/** Whether two lines make a cross: one rises, the other falls, and they meet away from the ends of both. */
function makeCross(a: Shape, b: Shape): boolean {
	const [from, to] = [a.points[0], a.points[a.points.length - 1]];
	const [otherFrom, otherTo] = [b.points[0], b.points[b.points.length - 1]];
	const [dx, dy, ex, ey] = [to.x - from.x, to.y - from.y, otherTo.x - otherFrom.x, otherTo.y - otherFrom.y];
	if (dx * dy * ex * ey >= 0) return false;
	const [gapX, gapY] = [otherFrom.x - from.x, otherFrom.y - from.y];
	const cross = dx * ey - dy * ex;
	return [(gapX * ey - gapY * ex) / cross, (gapX * dy - gapY * dx) / cross].every((share) => share > END && share < 1 - END);
}

// The sizes of a drawn sign, in the tablet's units (a page is 1404 wide). On 45 local pages the dots under
// a cross were 8 to 11 units and the lines of the crosses 28 to 69. A big cross over a word is no sign, and
// the letters under it are no dots.
const DOT_MAX = 20;
const CROSS_MAX = 100;

/**
 * The page without the dots a cross was drawn over. Such a dot has exactly two bigger strokes around its
 * middle, both lines, that make a cross of a sign's size; a third one, as in a drawn box, and it stays.
 */
export function withoutCrossedDots(page: RmPage): RmPage {
	const shapes = new Map<RmStroke, Shape>();
	for (const stroke of page.layers.flatMap((layer) => layer.strokes)) {
		if (stroke.points.length > 0) shapes.set(stroke, shapeOf(stroke.points));
	}
	const all = [...shapes.values()];
	const crossedOut = (stroke: RmStroke): boolean => {
		const dot = shapes.get(stroke);
		if (dot === undefined || dot.size > DOT_MAX) return false;
		const [x, y] = [(dot.left + dot.right) / 2, (dot.top + dot.bottom) / 2];
		const over = all.filter((shape) => shape.size > 1.5 * dot.size && shape.left < x && x < shape.right && shape.top < y && y < shape.bottom);
		return over.length === 2 && over.every((shape) => shape.size <= CROSS_MAX && isLine(shape)) && makeCross(over[0], over[1]);
	};
	return { ...page, layers: page.layers.map((layer) => ({ ...layer, strokes: layer.strokes.filter((stroke) => !crossedOut(stroke)) })) };
}
