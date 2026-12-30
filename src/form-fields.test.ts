// The forms here are written for these tests. reMarkable's own files stay out of this public repo.

import { describe, expect, it } from "vitest";
import { formFields, headingOf, headingTag } from "./form-fields";
import type { TemplateShape } from "./page-template";
import type { RmPage, RmStroke } from "./rm-parser";

const heading = (text: string, x: number, y: number): TemplateShape => ({ kind: "text", text, x, y, size: 20, bold: true });
const printed = (...points: [number, number][]): TemplateShape => ({ kind: "path", lines: [points.map(([x, y]) => ({ x, y }))], width: 2, stroke: 0, fill: null });
const box = (x: number, y: number) => printed([x, y], [x + 20, y], [x + 20, y - 20], [x, y - 20], [x, y]);

/** A word as one stroke, 30 px high, standing on `y`. */
const word = (id: string, x: number, y: number, width = 100): RmStroke => ({
	layerId: "l",
	id,
	timestamp: "1",
	penType: 15,
	color: 0,
	brushSize: 2,
	points: [
		{ x, y: y - 30, speed: 0, width: 8, direction: 0, pressure: 1 },
		{ x: x + width, y, speed: 0, width: 8, direction: 0, pressure: 1 },
	],
});

const pageWith = (shapes: TemplateShape[], strokes: RmStroke[], pattern?: true): RmPage => ({
	formatVersion: 6,
	layers: [{ id: "l", name: null, strokes } as unknown as RmPage["layers"][number]],
	background: { widthPx: 1000, shapes, ...(pattern === true ? { pattern } : {}) },
});

/** The fields in reading order, each as its heading and the ids of its strokes. */
const read = (page: RmPage) => formFields(page)?.map((field) => [field.heading, field.scene.layers.flatMap((layer) => layer.strokes.map((stroke) => stroke.id))]) ?? null;

/** Four fields, two by two, parted by an upright line; a title over the left two and a date over the right two. */
const MATRIX = [
	heading("Goal", -480, 60),
	heading("Date", 20, 60),
	heading("/", 120, 60),
	heading("Urgent", -480, 160),
	heading("Not urgent", 20, 160),
	heading("Tasks for others", -480, 660),
	heading("Unnecessary", 20, 660),
	printed([0, 120], [0, 1100]),
	...[250, 350, 750, 850].flatMap((y) => [box(-480, y), box(20, y)]),
];

describe("formFields", () => {
	it("puts each line under the heading it was written below, side by side and one below the other, however far down it stands", () => {
		const page = pageWith(MATRIX, [word("others", -440, 850), word("urgent", -440, 350), word("release", -400, 60), word("not", 60, 250), word("un", 60, 750), word("day", 80, 60, 30)]);

		expect(read(page)).toEqual([
			["Goal", ["release"]],
			["Date", ["day"]],
			["Urgent", ["urgent"]],
			["Not urgent", ["not"]],
			["Tasks for others", ["others"]],
			["Unnecessary", ["un"]],
		]);
	});

	it("shows a reader the field's own column alone", () => {
		const fields = formFields(pageWith(MATRIX, [word("urgent", -440, 250), word("not", 60, 250)]))!;
		expect(fields.map((field) => field.scene.background?.column)).toEqual([
			{ left: -500, right: 0 },
			{ left: 0, right: 500 },
		]);
	});

	// "Date" printed at the right of a title stands over the end of every long line below it.
	it("keeps a long line whole when its end stands under a heading printed further right", () => {
		const words = [word("a", -400, 250), word("b", -280, 250), word("c", -160, 250), word("d", -40, 250), word("e", 80, 250), word("f", 200, 250)];
		expect(read(pageWith([heading("To do", -480, 100), heading("Date", 100, 100)], words))).toEqual([["To do", ["a", "b", "c", "d", "e", "f"]]]);
		// No heading over its start: the line stands under none, as on the tablet's own checklist.
		expect(read(pageWith([heading("Deadline", 100, 100)], words))).toEqual([[null, ["a", "b", "c", "d", "e", "f"]]]);
	});

	it("parts two columns without a line between them where a printed box stands between the writing", () => {
		const shapes = [heading("To do", -480, 100), heading("Doing", 0, 100), box(-480, 250), box(0, 250)];
		expect(read(pageWith(shapes, [word("left", -440, 250, 430), word("right", 30, 250)]))).toEqual([
			["To do", ["left"]],
			["Doing", ["right"]],
		]);
	});

	it("takes a heading centred between two printed lines for the whole column", () => {
		const shapes = [heading("Mo", -420, 100), heading("Tu", -20, 100), heading("We", 380, 100), printed([-200, 60], [-200, 900]), printed([200, 60], [200, 900])];
		expect(read(pageWith(shapes, [word("mo", -490, 250), word("tu", -190, 250), word("we", 210, 250)]))).toEqual([
			["Mo", ["mo"]],
			["Tu", ["tu"]],
			["We", ["we"]],
		]);
	});

	// The transcript does not say where a field ends, so what follows one would read as part of it.
	it("ends a column at the next heading beside it when the printed line stands behind that one", () => {
		const shapes = [heading("Priorities", -480, 100), heading("Schedule", -100, 100), printed([300, 60], [300, 900])];
		expect(read(pageWith(shapes, [word("task", -470, 250), word("hour", -90, 250)]))).toEqual([
			["Priorities", ["task"]],
			["Schedule", ["hour"]],
		]);
	});

	it("puts writing under no heading before the first field that names a task, and after a day to fill in", () => {
		const shapes = [heading("Deadline", 100, 60), heading("Doing", 100, 200)];
		expect(read(pageWith(shapes, [word("loose", -400, 400), word("doing", 120, 400), word("day", 220, 60)]))).toEqual([
			["Deadline", ["day"]],
			[null, ["loose"]],
			["Doing", ["doing"]],
		]);
	});

	/** A dot of the pen, a few pixels wide. */
	const dot = (id: string, x: number, y: number): RmStroke => ({ ...word(id, x, y, 6), points: word(id, x, y, 6).points.map((point, i) => ({ ...point, y: y + 2 * i })) });

	// Seen on a real page (2026-12-29): a mark of 10 px at the edge, alone, was read as "/".
	it("reads no field whose only ink is a stray dot, and keeps the dot of a letter with its word", () => {
		const page = pageWith([heading("Goal", -480, 100), heading("Urgent", -480, 200)], [dot("stray", 450, 20), word("goal", -400, 105), dot("i above the heading", -350, 66), word("urgent", -400, 215), dot("i in the field above", -350, 176)]);
		expect(read(page)).toEqual([
			["Goal", ["goal", "i above the heading"]],
			["Urgent", ["urgent", "i in the field above"]],
		]);
		expect(formFields(pageWith(MATRIX, [dot("stray", 450, 20)]))).toBeNull();
	});

	it("keeps the bullet of a line in its own column, however close the writing on the other side of the printed line ends", () => {
		const page = pageWith(MATRIX, [word("urgent", -110, 250), dot("bullet", 20, 240), word("not", 60, 250), dot("bullet of the next line", 20, 440), word("far", 200, 450)]);
		expect(read(page)).toEqual([
			["Urgent", ["urgent"]],
			["Not urgent", ["bullet", "not", "bullet of the next line", "far"]],
		]);
	});

	it("says whether a field's writing starts beside its heading or below it", () => {
		expect(formFields(pageWith(MATRIX, [word("release", -400, 65), word("urgent", -440, 250)]))!.map((field) => [field.heading, field.beside])).toEqual([
			["Goal", true],
			["Urgent", false],
		]);
	});

	it("takes no hour of a day planner for a heading", () => {
		const shapes = [heading("Meetings", -480, 100), heading("8 am", -480, 200), heading("14 Uhr", -480, 300)];
		expect(read(pageWith(shapes, [word("a", -400, 210), word("b", -400, 310)]))).toEqual([["Meetings", ["a", "b"]]]);
	});

	it("finds no field on a page without a template, without a printed word, on a pattern, or without ink", () => {
		const ink = [word("a", 0, 250)];
		expect(formFields({ formatVersion: 6, layers: [] })).toBeNull();
		expect(formFields(pageWith([box(0, 250), heading("7:00", -480, 250)], ink))).toBeNull();
		expect(formFields(pageWith(MATRIX, ink, true))).toBeNull();
		expect(formFields(pageWith(MATRIX, []))).toBeNull();
	});
});

describe("headingTag", () => {
	it("makes one word of a printed heading that Obsidian takes as a tag", () => {
		expect(["Urgent", "Tasks for others", "Wichtig, nicht dringend", "Für später:", "To-do / Heute"].map(headingTag)).toEqual(["#urgent", "#tasks-for-others", "#wichtig-nicht-dringend", "#für-später", "#to-do-heute"]);
	});

	it("gives none for a day or a time to fill in, a letter, digits alone, or a sentence to the writer", () => {
		expect(["Date", "DATE", "Deadline", "Day:", "TIME", "Datum", "2027", "—", "M", "Write down what went well this week"].map(headingTag)).toEqual(Array(10).fill(null));
	});

	it("gives none for a month or a date, nor for a title that fits anything", () => {
		expect(["JANUARY", "Januar 2027", "Monday, 4 January", "février", "Notes", "NOTIZEN:", "Notes / Goals", "To-do", "TASKS", "Aufgaben", "WHEN"].map(headingTag)).toEqual(Array(11).fill(null));
		expect(["Monday", "Notes for Ben", "To do this week", "March plans"].map(headingTag)).toEqual(["#monday", "#notes-for-ben", "#to-do-this-week", "#march-plans"]);
	});
});

describe("headingOf", () => {
	it("knows a printed heading however the reader marked it up, and leaves a task of the same words to the writer", () => {
		const printed = ["Urgent", "★ Later"];
		expect(["## Urgent", "**URGENT:**", "## ★ Later"].map((line) => headingOf(line, printed))).toEqual(["Urgent", "Urgent", "★ Later"]);
		expect(["- [ ] Urgent", "• Urgent", "Urgent call", ""].map((line) => headingOf(line, printed))).toEqual(Array(4).fill(undefined));
	});
});
