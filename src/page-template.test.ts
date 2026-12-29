// The templates here are written for these tests. reMarkable's own files stay out of this public repo.

import { describe, expect, it } from "vitest";
import { templateShapes, type TemplateShape } from "./page-template";
import { TemplateError } from "./template-expr";

const SCREEN = { widthPx: 1000, heightPx: 2000, bottomPx: 2000 };
/** Ten pixels a letter, so a centred label can be checked by hand. */
const measure = (text: string) => text.length * 10;

const shapesOf = (items: unknown[], constants?: unknown[], canvas = SCREEN) => templateShapes({ constants, items }, canvas, measure);
const box = (x: unknown, y: unknown, width: unknown, height: unknown) => ({ x, y, width, height });
const LINE = { type: "path", data: ["M", 0, 0, "L", 100, 0] };

/** Where each path starts, as `x,y`. */
const starts = (shapes: TemplateShape[]) => shapes.map((shape) => (shape.kind === "path" ? `${shape.lines[0][0].x},${shape.lines[0][0].y}` : shape.text));

describe("templateShapes", () => {
	it("places a group's children by its box and its own size, x measured from the midline as ink is", () => {
		const shapes = shapesOf(
			[
				{
					type: "group",
					boundingBox: box("margin", 200, "templateWidth - 2 * margin", 80),
					children: [{ type: "path", strokeWidth: 2, data: ["M", 0, "parentHeight", "L", "parentWidth", "parentHeight"] }],
				},
			],
			[{ margin: 100 }, { unused: "margin * 2" }],
		);

		expect(shapes).toEqual([{ kind: "path", lines: [[{ x: -400, y: 280 }, { x: 400, y: 280 }]], width: 2, stroke: 0, fill: null }]);
	});

	it("places a text by its own drawn width, so a centred label is centred", () => {
		const label = { type: "text", text: "Tasks", fontSize: 24, bold: true, position: { x: "templateWidth / 2 - textWidth / 2", y: 90 } };
		expect(shapesOf([label])).toEqual([{ kind: "text", text: "Tasks", x: -25, y: 90, size: 24, bold: true }]);
	});

	it("repeats a group by a count, to the edges of the page, and down to where a scrolled page ends", () => {
		const group = (repeat: unknown) => ({ type: "group", boundingBox: box(500, 500, 300, 500), repeat, children: [LINE] });

		expect(starts(shapesOf([group({ rows: 2 })]))).toEqual(["0,500", "0,1000"]);
		expect(starts(shapesOf([group({ rows: "down" })]))).toEqual(["0,500", "0,1000", "0,1500"]);
		expect(starts(shapesOf([group({ rows: "down" })], [], { ...SCREEN, bottomPx: 2600 }))).toEqual(["0,500", "0,1000", "0,1500", "0,2000", "0,2500"]);
		expect(starts(shapesOf([group({ rows: "up" })]))).toEqual(["0,0", "0,500"]);
		expect(starts(shapesOf([group({ columns: "right" })]))).toEqual(["0,500", "300,500"]);
		expect(starts(shapesOf([group({ columns: "left" })]))).toEqual(["-600,500", "-300,500", "0,500"]);
		expect(starts(shapesOf([group({ columns: "infinite" })]))).toEqual(["-600,500", "-300,500", "0,500", "300,500"]);
	});

	it("draws a line without a width as a pale hairline, one with a width black, and a filled area without an edge", () => {
		const shapes = shapesOf([
			LINE,
			{ ...LINE, strokeWidth: 3 },
			{ ...LINE, strokeColor: "#ff0000" },
			{ ...LINE, fillColor: "#ffffff" },
			{ ...LINE, fillColor: "#00000000", strokeWidth: 1 },
		]);
		expect(shapes.map((shape) => shape.kind === "path" && [shape.width, shape.stroke, shape.fill])).toEqual([
			[1, 225, null],
			[3, 0, null],
			[1, 76, null],
			[1, null, 255],
			[1, 0, null],
		]);
	});

	it("closes a path and follows a curve to its end", () => {
		const [closed, curved] = shapesOf([
			{ type: "path", data: ["M", 500, 0, "L", 540, 0, "L", 540, 40, "Z"] },
			{ type: "path", data: ["M", 500, 0, "C", 500, 60, 600, 60, 600, 0] },
		]);
		expect(closed.kind === "path" && closed.lines[0].at(-1)).toEqual({ x: 0, y: 0 });
		const line = curved.kind === "path" ? curved.lines[0] : [];
		expect(line.at(-1)).toEqual({ x: 100, y: 0 });
		// The middle of this curve lies three quarters of the way to its two handles.
		expect(line[6]).toEqual({ x: 50, y: 45 });
	});

	it("leaves out what is not visible on this screen", () => {
		const shapes = shapesOf([
			{ ...LINE, visible: false },
			{ ...LINE, visible: "templateWidth > 1500" },
			{ ...LINE, visible: "templateWidth < 1500" },
			{ ...LINE, visible: true },
		]);
		expect(shapes).toHaveLength(2);
	});

	// Half a form is worse than none: nobody could tell what is missing from it.
	it("refuses a template as a whole when any part of it cannot be read, or it asks for more than a page can hold", () => {
		const broken: [string, unknown][] = [
			["no template at all", null],
			["no items", {}],
			["an item of an unknown kind", { items: [{ type: "image" }] }],
			["an unknown path command", { items: [{ type: "path", data: ["M", 0, 0, "Q", 1, 1, 2, 2] }] }],
			["a path that does not start with M", { items: [{ type: "path", data: ["L", 0, 0] }] }],
			["a path that ends inside a point", { items: [{ type: "path", data: ["M", 0] }] }],
			["a name it does not know", { items: [{ ...LINE, strokeWidth: "somethingNew" }] }],
			["a division by zero", { items: [{ ...LINE, strokeWidth: "1 / 0" }] }],
			["a repeated group without a height", { items: [{ type: "group", boundingBox: box(0, 0, 10, 0), repeat: { rows: "down" }, children: [] }] }],
			["more tiles than a page can hold", { items: [{ type: "group", boundingBox: box(0, 0, 1, 1), repeat: { rows: "down", columns: "right" }, children: [LINE] }] }],
			["more shapes than a page can hold", { items: [{ type: "group", boundingBox: box(0, 0, 1000, 1), repeat: { rows: 15000 }, children: [LINE, LINE] }] }],
		];
		for (const [what, template] of broken) expect(() => templateShapes(template, SCREEN, measure), what).toThrow(TemplateError);
	});
});
