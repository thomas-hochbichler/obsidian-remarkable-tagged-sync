import { describe, expect, it, vi } from "vitest";
import { pageOf, stroke } from "../tests/support/crossed-dot-page";
import { BUILTIN_TEMPLATES } from "./builtin-templates";
import { backgroundReader } from "./page-background";
import { type DeviceCanvas, PAPER_PRO, RM_1_2 } from "./pdf-renderer";

/** What a page on one of the tablet's own templates gets, its x counted from the page's left edge. */
async function printed(template: string, canvas: DeviceCanvas, page = pageOf()) {
	const raw = { getEntries: vi.fn(), getHash: vi.fn() };
	const { background } = await backgroundReader({ raw } as unknown as Parameters<typeof backgroundReader>[0], [])(page, template, canvas);
	expect(raw.getEntries).not.toHaveBeenCalled();
	const left = canvas.widthPx / 2;
	const across: number[] = [];
	const down: number[] = [];
	const boxes: number[][] = [];
	const words: [string, number, number][] = [];
	const round = (value: number) => Math.round(value * 10) / 10;
	for (const shape of background!.shapes) {
		if (shape.kind === "text") {
			words.push([shape.text, round(shape.x + left), round(shape.y)]);
			continue;
		}
		for (const points of shape.lines) {
			const [xs, ys] = [points.map(({ x }) => round(x + left)), points.map(({ y }) => round(y))];
			if (points.length > 2) boxes.push([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]);
			else if (ys[0] === ys[1]) across.push(ys[0]);
			else down.push(xs[0]);
		}
	}
	return { across, down: [...new Set(down)].sort((a, b) => a - b), boxes, words, pattern: background!.pattern };
}

// Every number here is read off the PDF reMarkable's app exports of a page on that template (2026-12-29).
// The handwriting of 81 Paper Pro pages follows the same distances between lines.
describe("the tablet's own templates", () => {
	it("rules the lines and the margins where the tablet does, on either screen", async () => {
		for (const [size, first, second] of [["small", 0, 52], ["medium", 177.8, 256.5], ["large", 162, 259]] as const) {
			for (const [canvas, margin] of [[RM_1_2, 244], [PAPER_PRO, 208]] as const) {
				const lines = await printed(`P Lines ${size}`, canvas);
				expect(lines.across.slice(0, 2)).toEqual([first, second]);
				expect(lines.across.at(-1)).toBeGreaterThan(canvas.heightPx - 100);

				const margins = await printed(`P Margin ${size}`, canvas);
				expect(margins.across.slice(0, 2)).toEqual(size === "small" ? [154, 206] : [first, second]);
				expect([lines.down, margins.down]).toEqual([[], [margin]]);
				expect([lines.pattern, margins.pattern]).toEqual([true, true]);
			}
		}
	});

	it("draws the squares where the tablet does, on either screen", async () => {
		for (const [template, pitch, down, downPro] of [
			["P Grid small", 52, [1, 53], [17, 69]],
			["P Grid medium", 78.3, [0.9, 79.2], [43.2, 121.5]],
			["P Grid large", 104, [0, 104], [68, 172]],
		] as const) {
			for (const [canvas, columns] of [[RM_1_2, down], [PAPER_PRO, downPro]] as const) {
				const grid = await printed(template, canvas);
				expect(grid.across.slice(0, 2)).toEqual([0, pitch]);
				expect(grid.down.filter((x) => x >= 0).slice(0, 2)).toEqual(columns);
				expect(grid.pattern).toBe(true);
			}
		}
	});

	it("draws the dots where the tablet does, on either screen", async () => {
		for (const [template, first, firstPro] of [["P Dots S", [0, 42.5], [6.5, 49]], ["P Dots large", [75, 153], [39, 117]]] as const) {
			for (const [canvas, columns] of [[RM_1_2, first], [PAPER_PRO, firstPro]] as const) {
				const { boxes, pattern } = await printed(template, canvas);
				expect(boxes.filter(([x, y]) => x >= 0 && y === 0).slice(0, 2)).toEqual(columns.map((x) => [x, 0, x + 1, 1]));
				expect(pattern).toBe(true);
			}
		}
	});

	it("draws Cornell with its column, its 17 lines and the line above the summary", async () => {
		for (const [canvas, column] of [[RM_1_2, 451], [PAPER_PRO, 415]] as const) {
			const { across, down, pattern } = await printed("P Cornell", canvas);
			expect(across).toHaveLength(18);
			expect([across[0], across[1], across.at(-1)]).toEqual([1401, 103, 1325.4]);
			expect(down).toEqual([column]);
			expect(pattern).toBe(true);
		}
	});

	it("draws the checklist's boxes and the day's lines, and a reader is shown both", async () => {
		for (const [canvas, box, deadline, heading] of [[RM_1_2, 86, 1224, 347], [PAPER_PRO, 50, 1332, 455]] as const) {
			const list = await printed("P Checklist", canvas);
			expect(list.boxes.slice(0, 2)).toEqual([[box, 270, box + 55, 325], [box, 367.4, box + 55, 422.4]]);
			expect(list.across.slice(0, 3)).toEqual([192, 325, 422.4]);
			expect(list.words).toEqual([["Deadline", deadline, 152]]);

			const plan = await printed("P Day", canvas);
			expect(plan.across.slice(0, 4)).toEqual([145, 245, 379, 495.5]);
			expect(plan.words.slice(0, 2)).toEqual([["Day:", heading, 95], ["TIME", heading - 305, 205]]);
			expect([list.pattern, plan.pattern]).toEqual([undefined, undefined]);
		}
	});

	it("draws the week planners with their days in order, on either screen", async () => {
		const week = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
		for (const canvas of [RM_1_2, PAPER_PRO]) {
			for (const [template, days] of [["P Week", week], ["P Week US", ["Sunday", ...week.slice(0, 6)]], ["P Week 2", week]] as const) {
				const { words, pattern } = await printed(template, canvas);
				expect(words.map(([word]) => word)).toEqual(["Week", "WEEK NUMBER:", ...days]);
				expect(pattern).toBeUndefined();
			}
			expect((await printed("P Week", canvas)).down).toHaveLength(6);
		}
		// Two days beside each other in three rows, which share the height below the heading.
		expect([...new Set((await printed("P Week 2", RM_1_2)).across)]).toEqual([146, 223, 312, 772.7, 861.7, 1322.3, 1411.3]);
		expect([...new Set((await printed("P Week 2", PAPER_PRO)).across)]).toEqual([146, 223, 312, 868.7, 957.7, 1514.3, 1603.3]);
	});

	it("goes on with lines, squares, dots and boxes to the end of a scrolled page", async () => {
		// The longest page the PDF draws is 20 screens.
		for (const bottom of [6000, 37000]) {
			const scrolled = pageOf(stroke([0, 100], [0, bottom]));
			for (const [template] of [...BUILTIN_TEMPLATES].filter(([name]) => /Lines|Margin|Grid|Dots|Checklist|Day/.test(name))) {
				const { across, boxes } = await printed(template, RM_1_2, scrolled);
				expect(Math.max(...across, ...boxes.map((box) => box[3])), template).toBeGreaterThan(bottom - 120);
			}
		}
	});

	it("covers a page widened by panning, whose sides are as far apart as the screen is high", async () => {
		const half = RM_1_2.heightPx / 2;
		const wide = pageOf(stroke([-half + 10, 100], [half - 10, 100]));
		for (const template of ["P Lines medium", "P Grid medium", "P Dots S", "P Cornell", "P Checklist"]) {
			const raw = {} as Parameters<typeof backgroundReader>[0];
			const { background } = await backgroundReader(raw, [])(wide, template, RM_1_2);
			const xs = background!.shapes.flatMap((shape) => (shape.kind === "path" ? shape.lines.flat().map(({ x }) => x) : []));
			expect(Math.min(...xs), template).toBeLessThan(-half + 80);
			expect(Math.max(...xs), template).toBeGreaterThan(half - 80);
		}
	});
});
