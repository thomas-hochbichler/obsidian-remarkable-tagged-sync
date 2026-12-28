import { describe, expect, it } from "vitest";
import { DOT, FALLING, pageOf, RISING, stroke, WORDS } from "../tests/support/crossed-dot-page";
import { withoutCrossedDots } from "./crossed-dots";
import type { RmStroke } from "./rm-parser";

const left = (...strokes: RmStroke[]) => withoutCrossedDots(pageOf(...strokes)).layers.flatMap((layer) => layer.strokes);

describe("withoutCrossedDots", () => {
	it("takes out the dot a cross was drawn over, and nothing else", () => {
		expect(left(DOT, FALLING, RISING, WORDS)).toEqual([FALLING, RISING, WORDS]);
	});

	it("finds the cross when it lies on another layer than its dot", () => {
		const page = { ...pageOf(DOT, WORDS), layers: [...pageOf(DOT, WORDS).layers, { id: "layer-2", name: null, strokes: [FALLING, RISING] }] };
		expect(withoutCrossedDots(page).layers.map((layer) => layer.strokes)).toEqual([[WORDS], [FALLING, RISING]]);
	});

	// The user's own page: one line of the cross was less than twice as long as the dot was wide.
	it("takes out the dot under a small cross", () => {
		const short = stroke([21, 21], [30, 30], [38, 38]);
		expect(left(DOT, short, RISING)).toEqual([short, RISING]);
	});

	it("keeps a dot that marks an open task", () => {
		expect(left(DOT, WORDS)).toEqual([DOT, WORDS]);
	});

	it("keeps a dot beside a cross", () => {
		const beside = stroke([65, 25], [73, 27], [70, 34]);
		expect(left(beside, FALLING, RISING)).toEqual([beside, FALLING, RISING]);
	});

	it("keeps a dot with one line through it, or two that do not cross", () => {
		const parallel = stroke([14, 10], [34, 30], [54, 50]);
		const touchingEnds = stroke([10, 10], [48, 8]);
		expect(left(DOT, FALLING)).toEqual([DOT, FALLING]);
		expect(left(DOT, FALLING, parallel)).toEqual([DOT, FALLING, parallel]);
		expect(left(DOT, FALLING, touchingEnds)).toEqual([DOT, FALLING, touchingEnds]);
	});

	it("keeps a dot under two lines that meet only at their ends, as in a tick or an arrow", () => {
		const down = stroke([10, 10], [50, 50]);
		const up = stroke([48, 52], [90, 8]);
		const dot = stroke([45, 40], [50, 45]);
		expect(left(dot, down, up)).toEqual([dot, down, up]);
	});

	it("keeps a dot inside a curve, as in a letter or a circle", () => {
		const loop = stroke([10, 10], [50, 10], [50, 50], [10, 50], [12, 14]);
		expect(left(DOT, loop, RISING)).toEqual([DOT, loop, RISING]);
	});

	it("keeps what stands in a box with a cross in it", () => {
		const frame = stroke([5, 5], [55, 5], [55, 55], [5, 55], [5, 5]);
		expect(left(frame, DOT, FALLING, RISING)).toEqual([frame, DOT, FALLING, RISING]);
	});

	it("keeps the letters of a word crossed out with a big cross", () => {
		const letters = [0, 1, 2, 3, 4, 5].map((i) => stroke([60 + 25 * i, 40], [70 + 25 * i, 60], [78 + 25 * i, 42]));
		const cross = [stroke([10, 5], [250, 95]), stroke([10, 95], [250, 5])];
		expect(left(...letters, ...cross)).toEqual([...letters, ...cross]);
	});

	it("keeps a letter under a cross of a sign's size", () => {
		const letter = stroke([18, 18], [30, 42], [43, 20], [42, 42]);
		expect(left(letter, FALLING, RISING)).toEqual([letter, FALLING, RISING]);
	});

	it("passes over a stroke without points", () => {
		const empty = stroke();
		expect(left(empty, DOT, FALLING, RISING)).toEqual([empty, FALLING, RISING]);
	});
});
