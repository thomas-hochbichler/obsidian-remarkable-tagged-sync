import { describe, expect, it } from "vitest";
import { evaluateExpression, TemplateError } from "./template-expr";

const SCOPE = { templateWidth: 1404, templateHeight: 1872, margin: 100 };

describe("evaluateExpression", () => {
	it("reads arithmetic, comparisons and choices over the screen's size and the template's own names", () => {
		const cases: [string, number][] = [
			["12.5", 12.5],
			["templateWidth / 2 - margin", 602],
			["2 + 3 * 4", 14],
			["(2 + 3) * 4", 20],
			["10 - 4 - 3", 3],
			["-margin + +5", -95],
			["margin < 100 || margin > 100", 0],
			["templateWidth > 1500 ? 1 : 2", 2],
			["templateWidth <= 1404 && margin != 100 || 7", 7],
			["margin == 100 ? templateHeight >= 1872 ? 1 : 2 : 3", 1],
			["margin > 200 || 5", 5],
			["margin || 5", 100],
			["margin > 200 && 5", 0],
			["(margin == 1) + (margin != 100) + (margin <= 1) + (margin >= 200)", 0],
			["(margin == 100) + (margin != 1) + (margin <= 100) + (margin >= 100) + (margin < 200) + (margin > 1)", 6],
		];
		for (const [source, value] of cases) expect(evaluateExpression(source, SCOPE), source).toBe(value);
	});

	// The branch not taken counts too: a name the plugin does not know must fail on every screen, not only
	// on the one whose size picks that branch.
	it("refuses what it cannot read, and a name it does not know in the branch not taken too", () => {
		for (const source of ["", "margin +", "(margin", "margin margin", "margin ? 1", "margin; 1", "* 2", "unknown + 1", "margin > 0 ? 1 : unknown"]) {
			expect(() => evaluateExpression(source, SCOPE), JSON.stringify(source)).toThrow(TemplateError);
		}
	});
});
