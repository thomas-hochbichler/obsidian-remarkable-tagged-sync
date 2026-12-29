// What the tablet's own templates print. They are in its firmware and never in the account, so a page on
// one gives no more than its name.
//
// These are drawings of our own, never reMarkable's files: the places were measured on the user's tablets
// and in the PDFs reMarkable's app exports. They are written in the form an installed template has, so
// `templateShapes` lays them out for either screen size.

/** From `paperOriginX`, the left edge of a square as wide as the screen is high: where most of them start. */
const fromOrigin = (x: number) => `paperOriginX + ${x}`;
const fromMiddle = (x: number) => `templateWidth / 2 + ${x}`;
const line = (x1: number | string, y1: number, x2: number | string, y2: number | string) => ({ type: "path", data: ["M", x1, y1, "L", x2, y2] });
const text = (words: string, fontSize: number, x: number | string, y: number) => ({ type: "text", text: words, fontSize, position: { x, y } });

/** A group drawn again and again down the page. Its children count x from `paperOriginX`. */
const rows = (y: number, height: number, ...children: object[]) => ({
	type: "group",
	boundingBox: { x: "paperOriginX", y, width: "templateHeight", height },
	repeat: { rows: "down" },
	children,
});

/** One line across the page, however wide it was panned. */
const across = (y: number) => line("paperOriginX", y, "paperOriginX + templateHeight", y);
/** Lines across the page. */
const ruled = (y: number, pitch: number) => rows(y, pitch, line(0, 0, "parentWidth", 0));
/** A line down the page, on to the end of a scrolled one. */
const upright = (x: number) => rows(0, 936, line(x, 0, x, "parentHeight"));
/** Lines down the page, side by side over the whole square, so a page widened by panning is covered too. */
const columns = (x: number, pitch: number) => ({
	type: "group",
	boundingBox: { x: fromOrigin(x), y: 0, width: pitch, height: "templateHeight" },
	repeat: { rows: "down", columns: `templateHeight / ${pitch} + 1` },
	children: [line(0, 0, 0, "parentHeight")],
});
/** The height of the largest screen, a Paper Pro's: no square is wider. */
const WIDEST_PX = 2160;
/** One shape for each row of dots: one for each dot would be too many on a long page. */
const dots = (x: number, pitch: number) => {
	const row = Array.from({ length: Math.ceil(WIDEST_PX / pitch) + 1 }, (_, i) => x + i * pitch);
	return rows(0, pitch, { type: "path", fillColor: "#000000", strokeWidth: 1, data: row.flatMap((at) => ["M", at, 0, "L", at + 1, 0, "L", at + 1, 1, "L", at, 1, "Z"]) });
};

/** A day's name, in the middle of its field. Fields are given in parts of the screen's width. */
const day = (name: string, from: number, to: number, y: number) => text(name, 32, `templateWidth * ${(from + to) / 2} - textWidth / 2`, y);

const WEEK_TOP = [text("Week", 72, "templateWidth / 2 - 90", 96), text("WEEK NUMBER:", 25, 30, 194), line(0, 146, "templateWidth", 146)];

/** Seven days beside each other. */
const week = (...days: string[]) => [
	...WEEK_TOP,
	line(0, 224, "templateWidth", 224),
	line(0, 312, "templateWidth", 312),
	...days.flatMap((name, i) => [day(name, i / 7, (i + 1) / 7, 280), ...(i === 0 ? [] : [line(`templateWidth * ${i} / 7`, 224, `templateWidth * ${i} / 7`, "templateHeight")])]),
];

/** One of the three rows of the week with two days beside each other: a strip for the names, and the field below it. */
const weekRow = (row: number, ...children: object[]) => ({
	type: "group",
	boundingBox: { x: 0, y: `223 + ${row} * (templateHeight - 223) / 3`, width: "templateWidth", height: "(templateHeight - 223) / 3" },
	children: [line(0, 0, "templateWidth", 0), line(0, 89, "templateWidth", 89), line("templateWidth / 2", 0, "templateWidth / 2", "parentHeight"), ...children],
});

/** Lines, squares and dots to write on: the PDF shows them, and a reader has nothing to gain from them. */
const PATTERNS: Record<string, object[]> = {
	"P Lines small": [ruled(0, 52)],
	"P Lines medium": [ruled(177.8, 78.7)],
	"P Lines large": [ruled(162, 97)],
	"P Margin small": [ruled(154, 52), upright(478)],
	"P Margin medium": [ruled(177.8, 78.7), upright(478)],
	"P Margin large": [ruled(162, 97), upright(478)],
	"P Grid small": [ruled(0, 52), columns(-25, 52)],
	"P Grid medium": [ruled(0, 78.3), columns(0, 78.3)],
	"P Grid large": [ruled(0, 104), columns(-78, 104)],
	"P Dots S": [dots(-21, 42.5)],
	"P Dots large": [dots(-3, 78)],
	"P Cornell": [
		across(1401),
		line(fromOrigin(685), 0, fromOrigin(685), 1401),
		{ ...rows(103, 76.4, line(685, 0, "parentWidth", 0)), repeat: { rows: 17 } },
	],
};

/** Forms: a checkbox, or a heading that says what stands below it. */
const FORMS: Record<string, object[]> = {
	"P Checklist": [
		text("Deadline", 24, fromMiddle(522), 152),
		across(192),
		rows(270, 97.4, { type: "path", data: ["M", 320, 0, "L", 375, 0, "L", 375, 55, "L", 320, 55, "Z"] }, line(445, 55, "parentWidth", 55)),
	],
	"P Day": [
		text("Day:", 72, fromMiddle(-355), 95),
		text("TIME", 32, fromMiddle(-660), 205),
		text("DATE", 24, fromMiddle(490), 205),
		text("/", 24, fromMiddle(590), 205),
		text("/", 24, fromMiddle(635), 205),
		across(145),
		across(245),
		// 186 from the page's own left edge, on either screen.
		rows(379, 116.5, line("186 - paperOriginX", 0, "parentWidth", 0)),
	],
	"P Week": week("Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"),
	"P Week US": week("Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"),
	"P Week 2": [
		...WEEK_TOP,
		weekRow(0, day("Monday", 0, 0.5, 56.5), day("Tuesday", 0.5, 1, 56.5)),
		weekRow(1, day("Wednesday", 0, 0.5, 56.5), day("Thursday", 0.5, 1, 56.5)),
		weekRow(2, day("Friday", 0, 0.5, 56.5), day("Saturday", 0.5, 0.75, 56.5), day("Sunday", 0.75, 1, 56.5), line("templateWidth * 0.75", 0, "templateWidth * 0.75", "parentHeight")),
	],
};

/** A built-in template the plugin draws: its drawing, and whether it is only a pattern to write on. */
export interface BuiltinTemplate {
	drawing: { items: object[] };
	pattern: boolean;
}

/** By the name a page gives. */
export const BUILTIN_TEMPLATES: ReadonlyMap<string, BuiltinTemplate> = new Map(
	[PATTERNS, FORMS].flatMap((group) => Object.entries(group).map(([name, items]): [string, BuiltinTemplate] => [name, { drawing: { items }, pattern: group === PATTERNS }])),
);
