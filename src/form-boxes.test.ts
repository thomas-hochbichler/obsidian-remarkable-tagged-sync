// The forms here are written for these tests. reMarkable's own files stay out of this public repo.

import { describe, expect, it } from "vitest";
import { withPrintedBoxes, writtenBoxes, writtenRows } from "./form-boxes";
import type { TemplateShape } from "./page-template";
import type { RmPage, RmStroke } from "./rm-parser";

const printed = (...points: [number, number][]): TemplateShape => ({ kind: "path", lines: [points.map(([x, y]) => ({ x, y }))], width: 1, stroke: 225, fill: null });
/** A printed box of 50 px whose bottom line is at `y`. */
const box = (x: number, y: number) => printed([x, y - 50], [x + 50, y - 50], [x + 50, y], [x, y], [x, y - 50]);
const stroke = (...points: [number, number][]): RmStroke => ({
	layerId: "l",
	id: `s${points.join()}`,
	timestamp: "1",
	penType: 15,
	color: 0,
	brushSize: 2,
	points: points.map(([x, y]) => ({ x, y, speed: 0, width: 4, direction: 0, pressure: 1 })),
});
/** A word as one stroke, 50 px high, standing on `y`. */
const word = (x: number, y: number, width = 200) => stroke([x, y - 50], [x + width / 2, y - 25], [x + width, y]);
const cross = (x: number, y: number) => [stroke([x + 4, y - 46], [x + 46, y - 4]), stroke([x + 46, y - 46], [x + 4, y - 4])];
/** A tick that starts in its box and ends outside it. */
const tick = (x: number, y: number) => stroke([x + 8, y - 22], [x + 22, y - 5], [x + 62, y - 55]);

const page = (shapes: TemplateShape[], strokes: RmStroke[], background: Partial<NonNullable<RmPage["background"]>> = {}): RmPage => ({
	formatVersion: 6,
	layers: [{ id: "l", name: null, strokes } as unknown as RmPage["layers"][number]],
	background: { widthPx: 1400, shapes, ...background },
});
/** A checklist: a box every 100 px, each with a line to write on. */
const LIST = [100, 200, 300, 400, 500].flatMap((y) => [box(-600, y), printed([-500, y], [700, y])]);

describe("writtenBoxes", () => {
	it("says for each written line whether its printed box holds a cross or a tick, and passes over boxes with nothing beside them", () => {
		expect(writtenBoxes(page(LIST, [word(-450, 100), word(-200, 98), word(-450, 200), ...cross(-600, 200), word(-450, 400), tick(-600, 400)]))).toEqual([false, true, true]);
	});

	it("takes the line for the box it stands beside when the letters hang below it or a dot lies near the next one", () => {
		expect(writtenBoxes(page(LIST, [word(-450, 118), stroke([-300, 160], [-298, 162]), word(-450, 200)]))).toEqual([false, false]);
	});

	it("knows a line above the boxes as one without a box", () => {
		expect(writtenBoxes(page(LIST.slice(2),[word(-450, 60), word(-200, 62), word(-450, 200), word(-450, 300)]))).toEqual([null, false, false]);
	});

	it("goes by the place on the page, whatever order the template lists its boxes in", () => {
		expect(writtenBoxes(page([...LIST].reverse(), [word(-450, 200), ...cross(-600, 200), stroke(), word(-450, 100)]))).toEqual([false, true]);
	});

	it("says nothing about a page where lines stand side by side, so their order is not certain", () => {
		const two = [...LIST, box(100, 100), box(100, 200)];
		expect(writtenBoxes(page(two, [word(-450, 100), word(200, 100)]))).toBeNull();
		expect(writtenBoxes(page([box(100, 100)], [word(-450, 100), word(200, 100)]))).toBeNull();
	});

	it("keeps to the boxes of the field that is shown", () => {
		const two = [...LIST, box(100, 100), box(100, 200)];
		expect(writtenBoxes(page(two, [word(200, 100), word(200, 200), ...cross(100, 200)], { column: { left: 50, right: 700 } }))).toEqual([false, true]);
	});

	it("finds the boxes a planner prints in a narrow column of their own, and the marks in them, for the field beside it", () => {
		const field = page(LIST, [word(-450, 100), word(-450, 200)], { column: { left: -540, right: 700 } });
		const whole = page(LIST, [word(-450, 100), word(-450, 200), ...cross(-600, 200)]);
		expect(writtenBoxes(field, whole)).toEqual([false, true]);
		// Written far from the boxes: they belong to something else.
		expect(writtenBoxes(page(LIST, [word(0, 100), word(0, 200)], { column: { left: -540, right: 700 } }))).toBeNull();
	});

	it("takes writing for the line of a small box it stands a little above or below", () => {
		const small = (x: number, y: number) => printed([x, y - 16], [x + 16, y - 16], [x + 16, y], [x, y], [x, y - 16]);
		expect(writtenBoxes(page([small(-600, 100), small(-600, 200)], [word(-560, 92), word(-560, 192)]))).toEqual([false, false]);
	});

	it("counts a box drawn with two lines once", () => {
		const inner = printed([-595, 55], [-555, 55], [-555, 95], [-595, 95], [-595, 55]);
		expect(writtenBoxes(page([...LIST, inner], [word(-450, 100), ...cross(-600, 100), word(-450, 200)]))).toEqual([true, false]);
	});

	it("takes no squares to write in for checkboxes, nor a frame or a lone line", () => {
		const grid = [0, 50, 100, 150, 200].flatMap((x) => [box(-600 + x, 100), box(-600 + x, 150)]);
		expect(writtenBoxes(page(grid, [word(-540, 100)]))).toBeNull();
		expect(writtenBoxes(page([box(-600, 100), box(-300, 100)], [word(-500, 100, 300)]))).toBeNull();
		expect(writtenBoxes(page([printed([-600, 0], [600, 0], [600, 900], [-600, 900], [-600, 0]), printed([-500, 100], [700, 100])], [word(-450, 100)]))).toBeNull();
	});

	it("says nothing about a page without a template, on a pattern, or without writing beside a box", () => {
		const { background: _, ...bare } = page([], [word(-450, 100)]);
		expect(writtenBoxes(bare)).toBeNull();
		expect(writtenBoxes(page(LIST, [word(-450, 100)], { pattern: true }))).toBeNull();
		expect(writtenBoxes(page(LIST, []))).toBeNull();
		expect(writtenBoxes(page(LIST, cross(-600, 100)))).toBeNull();
	});
});

describe("writtenRows", () => {
	const inks = (...strokes: RmStroke[]) => writtenRows(page(LIST, strokes))?.map(({ ink }) => ink);
	const [first, second] = [[word(-450, 100), word(-200, 98)], [word(-450, 200)]];

	it("gives a line the same ink when its box is ticked, its strokes come in another order, or larger writing is added below", () => {
		const before = inks(...first, ...second)!;
		expect(new Set(before).size).toBe(2);
		expect(inks(...second, ...[...first].reverse(), ...cross(-600, 100))).toEqual(before);
		const large = [stroke([-450, 250], [-300, 340]), stroke([-280, 250], [-100, 340]), stroke([-90, 250], [40, 340]), stroke([60, 250], [200, 340])];
		expect(inks(...first, ...second, ...large)!.slice(0, 2)).toEqual(before);
		// The dot of an i on the line below, nearer to this one.
		expect(inks(...first, ...second, stroke([-300, 120], [-298, 122]))).toEqual(before);
	});

	it("gives a line another ink when a stroke is added to it, erased from it or changed", () => {
		const [ink] = inks(...first)!;
		for (const strokes of [[...first, word(100, 100)], [first[0]], [first[0], word(-200, 99)]]) expect(inks(...strokes)![0]).not.toBe(ink);
	});

	it("gives no ink to a line without a box, nor to one of dots alone", () => {
		expect(inks(stroke([-450, 75], [-448, 77]))).toEqual([null]);
		expect(writtenRows(page(LIST.slice(2), [word(-450, 60), word(-450, 200)]))).toEqual([{ ticked: null, ink: null }, { ticked: false, ink: expect.stringMatching(/^[0-9a-f]{8}$/) }]);
	});
});

describe("withPrintedBoxes", () => {
	it("gives each line without its box the one printed beside it, ticked where it holds ink", () => {
		expect(withPrintedBoxes("Aufbau Sa. 8:00\n\n- [x] Regenjacke\n\n- Beet 4-6\nKasse", [false, true, false, true])).toBe("- [ ] Aufbau Sa. 8:00\n\n- [x] Regenjacke\n\n- [ ] Beet 4-6\n- [x] Kasse");
	});

	it("leaves a line that starts with a box or a sign of its own, and one without a printed box", () => {
		const text = "Titel\n- [ ] Milch\nX Brot\n✓ Abo\n@Ben Folien\n• Holz\n> Beton";
		expect(withPrintedBoxes(text, [null, true, true, true, false, false, false])).toBe(text);
	});

	it("changes nothing when the reader gave more or fewer lines than were written, not counting empty boxes", () => {
		expect(withPrintedBoxes("Milch und\nBrot", [false])).toBe("Milch und\nBrot");
		expect(withPrintedBoxes("Milch Brot", [false, false])).toBe("Milch Brot");
		expect(withPrintedBoxes("Milch\n- [ ]\n- [ ] \nBrot", [false, true])).toBe("- [ ] Milch\n- [ ]\n- [ ] \n- [x] Brot");
	});
});
