// The fields of a form: which printed heading each piece of handwriting stands under.
//
// A template says where its headings are, and the scene says where the ink is, so this is geometry and
// never a model's guess. Asked for the headings, a model left them out by chance: the same page came back
// with all of them or with none of four when its picture was 20 px taller (2026-12-29). No rule here names
// a template; the only words named are those that ask for a day or a time.

import type { TemplateShape } from "./page-template";
import { measureText } from "./printed-text";
import type { PageBackground, RmPage, RmStroke } from "./rm-parser";

/** A heading or a line as two of them are compared: its letters and digits alone, whatever a reader made of the rest. */
const plain = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** An hour of a day planner: "8 am", "14 Uhr". */
const HOUR = /^\s*\d{1,2}(?:[:.]\d{2})?\s*(?:[ap]\.?m\.?|uhr|h)\s*$/iu;

/** Whether a printed text heads anything: it holds a letter, unlike "/" and "7:00", and is no hour. */
const isHeading = (text: string): boolean => /\p{L}/u.test(text) && !HOUR.test(text);

/** Every heading a page's template prints, whether anything is written below it or not. */
export function printedHeadings(page: RmPage | null): string[] {
	const background = page?.background;
	return background === undefined || background.pattern === true ? [] : background.shapes.flatMap((shape) => (shape.kind === "text" && isHeading(shape.text) ? [shape.text.trim()] : []));
}

/**
 * The printed heading a transcript line repeats, or undefined for a line that is the writer's own. A line
 * that starts with a sign or a box is theirs, whatever it says after it.
 */
export function headingOf(line: string, headings: readonly string[]): string | undefined {
	const bare = line.replace(/^[\s#*_]+|[\s*_]+$/gu, "");
	return headings.find((heading) => heading === bare || (/^[\p{L}\p{N}]/u.test(bare) && plain(heading) === plain(bare)));
}

/** Printed headings of the day a page is about. */
const DATE_LABELS: readonly string[] = ["date", "datum", "day", "tag"];
/** Printed headings of the day the page's tasks are due. */
const DEADLINE_LABELS: readonly string[] = ["deadline", "due", "duedate", "dueby", "fällig", "fälligam", "frist", "abgabe"];
const TIME_LABELS: readonly string[] = ["time", "zeit", "uhrzeit"];

/** What a printed heading asks for when it is a day: the page's own, or its tasks' deadline. */
export function dayLabel(heading: string): "date" | "deadline" | null {
	const word = plain(heading);
	return DATE_LABELS.includes(word) ? "date" : DEADLINE_LABELS.includes(word) ? "deadline" : null;
}

/** Headings that fit anything written below them: a tag of theirs would say no more than "this is a task". */
const CATCH_ALLS: readonly string[] = ["todo", "todos", "todolist", "task", "tasks", "tasklist", "checklist", "aufgabe", "aufgaben", "aufgabenliste", "checkliste", "list", "liste", "when", "wann", "done", "erledigt"];
/** The same, beside another word too: "Notes / Goals". */
const NOTES: readonly string[] = ["note", "notes", "notiz", "notizen"];

/** What the months or the weekdays of `days` are called, whole and short,in the languages printed planners mostly come in. */
function calendarNames(part: "month" | "weekday", days: readonly number[]): ReadonlySet<string> {
	const formats = ["en", "de", "fr", "es", "it", "nl", "pt"].flatMap((language) => (["long", "short"] as const).map((form) => new Intl.DateTimeFormat(language, { [part]: form, timeZone: "UTC" })));
	return new Set(formats.flatMap((format) => days.map((day) => plain(format.format(day)))));
}
const MONTHS = calendarNames("month", Array.from({ length: 12 }, (_, at) => Date.UTC(2027, at, 1)));
const WEEKDAYS = calendarNames("weekday", Array.from({ length: 7 }, (_, at) => Date.UTC(2027, 0, 1 + at)));

/** Whether a heading is a month or a date and nothing else: "January 2027", "Monday, 4 January". */
function isMonth(words: readonly string[]): boolean {
	const named = words.filter((word) => /\p{L}/u.test(word));
	return named.some((word) => MONTHS.has(word)) && named.every((word) => MONTHS.has(word) || WEEKDAYS.has(word));
}

/** More words than this are an instruction to the writer, not the name of a field. */
const MAX_TAG_WORDS = 5;

/**
 * The tag a task gets from the printed heading it stands under (`#tasks-for-others`). Null for a heading
 * that says nothing about the task: a day or a time to fill in, a month, "Notes" or "To do", a single
 * letter, a whole sentence.
 */
export function headingTag(heading: string): string | null {
	const words = heading.normalize("NFC").toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
	const letters = words.join("").match(/\p{L}/gu) ?? [];
	if (dayLabel(heading) !== null || TIME_LABELS.includes(plain(heading)) || letters.length < 2 || words.length > MAX_TAG_WORDS) return null;
	if (CATCH_ALLS.includes(plain(heading)) || heading.split("/").some((part) => NOTES.includes(plain(part))) || isMonth(words)) return null;
	return `#${words.join("-")}`;
}

/** The handwriting under one printed heading, as a page of its own. */
export interface FormField {
	/** The heading as printed; null for ink that stands under none. */
	readonly heading: string | null;
	/** Whether something is written on the heading's own line, as beside "Date". */
	readonly beside: boolean;
	/** The page with this field's ink alone. */
	readonly scene: RmPage;
}

interface Box {
	left: number;
	right: number;
	top: number;
	bottom: number;
}

/** A printed heading and the column below it, from its own top down to the next heading of that column. */
interface Heading {
	text: string;
	left: number;
	right: number;
	top: number;
	size: number;
}

/** A printed line that parts two columns: upright, and longer than a checkbox is tall. */
interface Divider {
	x: number;
	top: number;
	bottom: number;
}

const DIVIDER_MIN_PX = 150;
/** How far left of its heading a column's writing may start, in heading sizes. */
const HANG = 2;
/** A gap this many times the ink's height parts two pieces of writing on one line; words stand closer. */
const WIDE_GAP = 2;
/** A stroke smaller than this share of the ink's height is a dot: of a letter, a bullet, or a stray one. */
const DOT = 0.5;

type TextShape = Extract<TemplateShape, { kind: "text" }>;

function dividersOf(shapes: readonly TemplateShape[]): Divider[] {
	return shapes.flatMap((shape) =>
		shape.kind === "path"
			? shape.lines.flatMap((line) =>
					line.slice(1).flatMap((to, i) => {
						const from = line[i];
						const [top, bottom] = [Math.min(from.y, to.y), Math.max(from.y, to.y)];
						return Math.abs(from.x - to.x) < 1 && bottom - top >= DIVIDER_MIN_PX ? [{ x: from.x, top, bottom }] : [];
					}),
				)
			: [],
	);
}

/** The headings with their columns. */
function headingsOf({ shapes, widthPx }: PageBackground): Heading[] {
	const texts = shapes.filter((shape): shape is TextShape => shape.kind === "text" && isHeading(shape.text));
	const dividers = dividersOf(shapes);
	const edge = widthPx / 2;
	return texts.map((text) => {
		const width = measureText(text.text, text.size, text.bold);
		const middle = text.x + width / 2;
		const beside = texts.filter((other) => other !== text && Math.abs(other.y - text.y) < Math.max(text.size, other.size));
		const lines = dividers.filter((line) => line.top <= text.y + text.size && line.bottom >= text.y).map((line) => line.x);
		const lineLeft = Math.max(-Infinity, ...lines.filter((x) => x <= middle));
		const lineRight = Math.min(Infinity, ...lines.filter((x) => x > middle));
		const first = !beside.some((other) => other.x < text.x);
		// Between two printed lines the heading may be centred, so the column is what the lines enclose. So it
		// is at the page's edge, with a line on the other side or a heading that starts near that edge.
		const atEdge = first && (lineRight !== Infinity || text.x < -edge + widthPx * 0.15);
		const left = lineLeft !== -Infinity ? lineLeft : atEdge ? -Infinity : text.x - HANG * text.size;
		// The nearest heading to the right ends the column, unless a printed line stands before it.
		const following = closest(beside.filter((other) => other.x > text.x && other.x < lineRight), (other) => other.x);
		const next = following === null ? Infinity : following.x - HANG * following.size;
		return { text: text.text.trim(), left, right: Math.min(lineRight, next), top: text.y - text.size, size: text.size };
	});
}

function boxOf(stroke: RmStroke): Box {
	const box = { left: Infinity, right: -Infinity, top: Infinity, bottom: -Infinity };
	for (const { x, y } of stroke.points) {
		box.left = Math.min(box.left, x);
		box.right = Math.max(box.right, x);
		box.top = Math.min(box.top, y);
		box.bottom = Math.max(box.bottom, y);
	}
	return box;
}

const closest = <T>(items: readonly T[], distance: (item: T) => number): T | null => [...items].sort((a, b) => distance(a) - distance(b))[0] ?? null;

/** How far two boxes are apart, 0 when they touch. */
const apart = (a: Box, b: Box): number => Math.hypot(Math.max(0, a.left - b.right, b.left - a.right), Math.max(0, a.top - b.bottom, b.top - a.bottom));

/** The heading a point of the page stands under:the lowest one above it whose column it is in. */
function headingAt(headings: readonly Heading[], x: number, y: number): Heading | null {
	const above = headings.filter((heading) => heading.top <= y && x >= heading.left && x < heading.right);
	return closest(above, (heading) => y - heading.top);
}

/**
 * The page's ink by the heading it stands under, in the order the headings are read: from the top, and
 * from the left among those side by side. Null for a page without a printed heading.
 *
 * A stroke whose place is under another heading than the writing it continues stays with that writing: a
 * long line below "Title" does not end under a "Date" printed at the right. What parts two pieces of
 * writing on one line is a wide gap, or a printed line or box between them.
 *
 * A dot goes with the writing it is closest to, as the one of an "i" may stand above the heading beside
 * it. A field with no other ink is left out: shown a stray dot alone, a model reads a sign into it.
 */
export function formFields(page: RmPage): FormField[] | null {
	const background = page.background;
	if (background === undefined || background.pattern === true) return null;
	const headings = headingsOf(background);
	if (headings.length === 0) return null;

	const inked = page.layers.flatMap((layer) => layer.strokes.filter((stroke) => stroke.points.length > 0).map((stroke) => ({ stroke, box: boxOf(stroke) })));
	if (inked.length === 0) return null;
	const heights = inked.map(({ box }) => box.bottom - box.top).sort((a, b) => a - b);
	const height = Math.max(heights[Math.floor(heights.length * 0.75)], 20);
	const upright = background.shapes.flatMap((shape) =>
		shape.kind === "path"
			? shape.lines.flatMap((line) => line.slice(1).flatMap((to, i) => (Math.abs(line[i].x - to.x) < 1 && Math.abs(line[i].y - to.y) > 5 ? [{ x: to.x, top: Math.min(line[i].y, to.y), bottom: Math.max(line[i].y, to.y) }] : [])))
			: [],
	);

	const edge = background.widthPx / 2;
	const columnOf = (heading: Heading | null) => ({ left: Math.max(heading?.left ?? -Infinity, -edge), right: Math.min(heading?.right ?? Infinity, edge) });
	const owner = new Map<RmStroke, Heading | null>();
	const placed: { box: Box; heading: Heading | null }[] = [];
	const isDot = (box: Box) => Math.max(box.right - box.left, box.bottom - box.top) < DOT * height;
	const parted = (a: Box, b: Box) => upright.some((line) => line.x > Math.min(a.right, b.right) && line.x < Math.max(a.left, b.left) && line.top <= Math.max(a.bottom, b.bottom) && line.bottom >= Math.min(a.top, b.top));
	for (const { stroke, box } of inked.filter(({ box }) => !isDot(box)).sort((a, b) => a.box.left - b.box.left)) {
		const middle = (box.top + box.bottom) / 2;
		// A tick starts in its box or left of it, so a stroke is placed by its middle.
		const own = headingAt(headings, (box.left + box.right) / 2, middle);
		const before = placed.filter((other) => {
			const gap = box.left - other.box.right;
			if (gap > WIDE_GAP * height || other.box.top > middle || other.box.bottom < middle) return false;
			return !upright.some((line) => line.x > other.box.right && line.x < box.left && line.top <= middle + height && line.bottom >= middle - height);
		});
		const nearest = closest(before, (other) => box.left - other.box.right);
		const heading = nearest === null ? own : nearest.heading;
		owner.set(stroke, heading);
		placed.push({ box, heading });
	}
	if (placed.length === 0) return null;
	for (const { stroke, box } of inked.filter(({ box }) => isDot(box))) {
		const near = placed.filter((other) => apart(box, other.box) <= WIDE_GAP * height && !parted(box, other.box));
		const nearest = closest(near, (other) => apart(box, other.box));
		owner.set(stroke, nearest === null ? headingAt(headings, (box.left + box.right) / 2, (box.top + box.bottom) / 2) : nearest.heading);
	}

	const read: (Heading | null)[] = headings
		.filter((heading) => placed.some((other) => other.heading === heading))
		.sort((a, b) => (Math.abs(a.top - b.top) < Math.max(a.size, b.size) ? a.left - b.left : a.top - b.top));
	// The transcript has no mark for the end of a field, so ink under no heading goes before the first one
	// that gives its tasks a tag: after it, its lines would read as that field's.
	const loose = placed.filter(({ heading }) => heading === null).map(({ box }) => box.top);
	if (loose.length > 0) {
		const at = read.findIndex((heading) => heading!.top > Math.min(...loose) || headingTag(heading!.text) !== null);
		read.splice(at === -1 ? read.length : at, 0, null);
	}
	return read.map((heading) => ({
		heading: heading?.text ?? null,
		// The heading's line ends a size below its top; handwriting on it is larger and hangs lower.
		beside: heading !== null && placed.some((other) => other.heading === heading && (other.box.top + other.box.bottom) / 2 < heading.top + 1.75 * heading.size),
		scene: { ...page, background: { ...background, column: columnOf(heading) }, layers: page.layers.map((layer) => ({ ...layer, strokes: layer.strokes.filter((stroke) => owner.get(stroke) === heading) })) },
	}));
}
