// Due dates for Actions (Pro): the date words of a task line, turned into the day Tasks sorts by.
//
// Spec: `docs/specs/actions-from-signs.md`. Code over the item's own words, never a model call: the
// words stay in the item text, so a date read wrong is seen next to the words it came from. A line
// without date words gets the deadline written on its page, else no due date -- the plugin never invents
// a deadline.
//
// The word tables are the Intelligence Engine's (`src/intelligence/dates.ts` on its branch), read and
// ported rather than merged. That module read words a model had copied out; this one reads whole task
// lines, so its patterns are tighter: a short weekday needs a dot, a word such as "bis" before it, or
// a time after it; a dotted date needs its closing dot, a year, or a word such as "bis" before it; a
// slash date needs a year, or such a word or a weekday before it; and a named weekday wins over
// "morgen".

/** How a slash date with both numbers 12 or less is read: `5/1` is 5 January or May 1. */
export type DateOrder = "day-first" | "month-first";

/** The "Date order" setting: the system's order, or one the user sets. */
export type DateOrderChoice = "automatic" | DateOrder;

export const DATE_ORDER_CHOICES: Record<DateOrderChoice, string> = { automatic: "Automatic", "day-first": "Day first", "month-first": "Month first" };

export function isDateOrderChoice(value: unknown): value is DateOrderChoice {
	return typeof value === "string" && Object.keys(DATE_ORDER_CHOICES).includes(value);
}

/** The day order the system's locale writes a date in, and whether that locale named a region. */
export interface SystemDateOrder {
	readonly order: DateOrder;
	/** False when the system shows its language alone ("en"), whose order may not be the region's. */
	readonly region: boolean;
}

/**
 * The day order of the system, from the browser's language list (`navigator.languages`). Obsidian's
 * own locale is the language alone ("de"), but the list also carries the macOS language with its
 * region ("de-AT"; probe of 2026-12-27): the first entry with a region wins, else the first entry.
 */
export function systemDateOrder(languages: readonly string[]): SystemDateOrder {
	// A tag `Intl` cannot read is passed over rather than thrown: this runs before every sync, Free too.
	const tags = languages.flatMap((tag) => {
		try {
			return [new Intl.Locale(tag)];
		} catch {
			return [];
		}
	});
	const withRegion = tags.find((tag) => tag.region !== undefined);
	const parts = new Intl.DateTimeFormat(withRegion ?? tags[0], { day: "numeric", month: "numeric" }).formatToParts(calendarDay(2027, 0, 16));
	const order = parts.findIndex((part) => part.type === "day") < parts.findIndex((part) => part.type === "month") ? "day-first" : "month-first";
	return { order, region: withRegion !== undefined };
}

/** The order a run reads slash dates in: the one the user set, or the system's under "Automatic". */
export function dateOrderFor(choice: DateOrderChoice, languages: readonly string[]): DateOrder {
	return choice === "automatic" ? systemDateOrder(languages).order : choice;
}

interface DateWords {
	/** Index 0 = Sunday, as `Date.getUTCDay`. The full name first, then the short forms. */
	weekdays: string[][];
	/** Index 0 = January. */
	months: string[][];
	today: string[];
	tomorrow: string[];
	dayAfterTomorrow: string[];
	thisWeek: string[];
	nextWeek: string[];
	endOfMonth: string[];
	nextMonth: string[];
	/** Words that name no day at all: the line gets no due date. */
	never: string[];
	/** "in 3 Tagen" / "in 3 days": the unit words, each worth so many days and months. */
	units: { words: string[]; days: number; months: number }[];
	numbers: Record<string, number>;
}

const DATE_WORDS: readonly DateWords[] = [
	{
		weekdays: [["sonntag", "so"], ["montag", "mo"], ["dienstag", "di"], ["mittwoch", "mi"], ["donnerstag", "do"], ["freitag", "fr"], ["samstag", "sa", "sonnabend"]],
		months: [["januar", "jan", "jänner"], ["februar", "feb"], ["märz", "mär", "maerz"], ["april", "apr"], ["mai"], ["juni", "jun"], ["juli", "jul"], ["august", "aug"], ["september", "sep", "sept"], ["oktober", "okt"], ["november", "nov"], ["dezember", "dez"]],
		today: ["heute"],
		tomorrow: ["morgen"],
		dayAfterTomorrow: ["übermorgen"],
		thisWeek: ["diese woche", "ende der woche", "wochenende"],
		nextWeek: ["nächste woche", "nächster woche", "kommende woche"],
		endOfMonth: ["ende des monats", "monatsende", "ende monat"],
		nextMonth: ["nächsten monat", "nächster monat", "kommenden monat"],
		never: ["irgendwann", "demnächst", "bei gelegenheit"],
		units: [{ words: ["tag", "tage", "tagen"], days: 1, months: 0 }, { words: ["woche", "wochen"], days: 7, months: 0 }, { words: ["monat", "monate", "monaten"], days: 0, months: 1 }],
		numbers: { ein: 1, einem: 1, einer: 1, eine: 1, zwei: 2, drei: 3, vier: 4, fünf: 5, sechs: 6, sieben: 7, acht: 8, neun: 9, zehn: 10 },
	},
	{
		weekdays: [["sunday", "sun"], ["monday", "mon"], ["tuesday", "tue", "tues"], ["wednesday", "wed"], ["thursday", "thu", "thurs"], ["friday", "fri"], ["saturday", "sat"]],
		months: [["january", "jan"], ["february", "feb"], ["march", "mar"], ["april", "apr"], ["may"], ["june", "jun"], ["july", "jul"], ["august", "aug"], ["september", "sep", "sept"], ["october", "oct"], ["november", "nov"], ["december", "dec"]],
		today: ["today", "tonight"],
		tomorrow: ["tomorrow"],
		dayAfterTomorrow: ["day after tomorrow"],
		thisWeek: ["this week", "end of the week", "end of week", "weekend"],
		nextWeek: ["next week"],
		endOfMonth: ["end of the month", "end of month", "month end"],
		nextMonth: ["next month"],
		never: ["someday", "sometime", "eventually"],
		units: [{ words: ["day", "days"], days: 1, months: 0 }, { words: ["week", "weeks"], days: 7, months: 0 }, { words: ["month", "months"], days: 0, months: 1 }],
		numbers: { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 },
	},
];

const DAY_MS = 86_400_000;

/** A calendar day as UTC midnight, so no time zone or summer time can move it. */
function calendarDay(year: number, month: number, day: number): Date {
	return new Date(Date.UTC(year, month, day));
}

/** A `YYYY-MM-DD` day, as the index stores it, as a calendar day. */
export function dayOf(iso: string): Date {
	const [year, month, day] = iso.split("-").map(Number);
	return calendarDay(year, month - 1, day);
}

function isoDay(date: Date): string {
	return date.toISOString().slice(0, 10);
}

const addDays = (date: Date, days: number): Date => new Date(date.getTime() + days * DAY_MS);
const lastOfMonth = (year: number, month: number): Date => calendarDay(year, month + 1, 0);
const fridayOf = (date: Date): Date => addDays(date, (5 - date.getUTCDay() + 7) % 7);

function addMonths(date: Date, months: number): Date {
	const target = calendarDay(date.getUTCFullYear(), date.getUTCMonth() + months, 1);
	const last = lastOfMonth(target.getUTCFullYear(), target.getUTCMonth()).getUTCDate();
	return calendarDay(target.getUTCFullYear(), target.getUTCMonth(), Math.min(date.getUTCDate(), last));
}

const escapeRegExp = (phrase: string): string => phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Whether the text holds the phrase as words of their own, not inside a longer word. */
const holds = (text: string, phrase: string): boolean => new RegExp(`(^|[^\\p{L}])${escapeRegExp(phrase)}($|[^\\p{L}])`, "u").test(text);
const holdsAny = (text: string, phrases: readonly string[]): boolean => phrases.some((phrase) => holds(text, phrase));

type PhraseKey = "today" | "tomorrow" | "dayAfterTomorrow" | "thisWeek" | "nextWeek" | "endOfMonth" | "nextMonth" | "never";
const phrases = (key: PhraseKey): string[] => DATE_WORDS.flatMap((words) => words[key]);

/** A day of a month in a given year, or null when that day does not exist (31.2.). */
function inYear(year: number, month: number, day: number): Date | null {
	if (month < 0 || month > 11) return null;
	const date = calendarDay(year, month, day);
	return date.getUTCMonth() === month ? date : null;
}

function withYear(year: string, month: number, day: number): Date | null {
	return inYear(year.length === 2 ? 2000 + Number(year) : Number(year), month, day);
}

/** How many days before its anchor a due date without a year may lie and still be that past day. */
const OVERDUE_DAYS = 31;

/**
 * A date without a year, for a due date: the first such day on or after the day 31 days before
 * `anchor`. A day just past is a task written overdue, and stays as written: "bis 16.1." first seen on
 * 18.1.2027 is 2027-01-16, "19.12." on a page dated 20.12.2026 is 2026-12-19. An earlier day is the next
 * year's: "16.1." on a page dated 20.12.2026 is 2027-01-16. Moving an overdue task a year ahead would
 * hide it behind a deadline the writer never gave.
 */
function dueWithoutYear(month: number, day: number, anchor: Date): Date | null {
	const from = addDays(anchor, -OVERDUE_DAYS);
	const thisYear = inYear(from.getUTCFullYear(), month, day);
	if (thisYear !== null && thisYear.getTime() >= from.getTime()) return thisYear;
	// Also for a day this year does not have: 29 February may be the next year's.
	return inYear(from.getUTCFullYear() + 1, month, day);
}

/**
 * A date without a year, for the date written on a page: the latest such day at most a month after the
 * day the page was seen. A page is mostly dated the day it is written, which comes before its sync, and
 * a planning page may be dated a few days ahead: "8.1." on a page seen on 27.12.2026 is 2027-01-08,
 * "28.9." is 2026-09-28.
 */
function writtenBefore(month: number, day: number, seen: Date): Date | null {
	const latest = seen.getTime() + 31 * DAY_MS;
	for (const year of [seen.getUTCFullYear() + 1, seen.getUTCFullYear(), seen.getUTCFullYear() - 1]) {
		const date = inYear(year, month, day);
		if (date !== null && date.getTime() <= latest) return date;
	}
	return null;
}

/** How a date written without a year gets its year: the full date, or null when that day does not exist. */
type YearFor = (month: number, day: number) => Date | null;

/** The years a year of two digits may name, first and last: "1.8.10" is a version, not a day in 2010. */
type Years = readonly [number, number];

/** The first date one of the patterns finds, tried in order, that has no two-digit year outside `years`. */
function firstDate(text: string, years: Years, patterns: readonly RegExp[]): RegExpMatchArray | undefined {
	const plausible = (year: string | undefined) => year?.length !== 2 || (2000 + Number(year) >= years[0] && 2000 + Number(year) <= years[1]);
	for (const pattern of patterns) {
		const hit = [...text.matchAll(pattern)].find((match) => plausible(match[3]));
		if (hit !== undefined) return hit;
	}
	return undefined;
}

// "2 may be enough", "we may 2 of us": a small "may" before a word or a number is the verb. Before a year,
// or at the end of a phrase ("5 may"), it is the month, as a capital one always is.
const VERB_MAY = /(?<!\p{L})may(?=\s+(?!\d{4}(?!\d))[\p{L}\d])/gu;

/** A line as {@link absolute} reads it: lower-cased, without the verb "may" and without times. */
const searched = (line: string): string => withoutTimes(line.replace(VERB_MAY, "_").toLowerCase());

// A word that says a day follows, so "bis Fr" counts as Friday.
const SURE_BEFORE_DAY = ["bis", "ab", "by", "until", "till", "til"];
// "am" and "on" say it too, but not before a small "so": "I am so tired", "work on so called fixes".
const BEFORE_DAY = [...SURE_BEFORE_DAY, "am", "on"];
// A word that says a date follows, so "bis 20.1" counts without its closing dot: those before a day,
// and a few that lead only a date ("vom 3.2.").
const DATE_LEAD = [...BEFORE_DAY, "vom", "zum", "due"].join("|");

/**
 * The absolute date in the text: ISO, a slash date, a dotted date, or a day with a month name. Null
 * for a date that does not exist ("31.2."), undefined when the text holds none.
 */
function absolute(text: string, yearFor: YearFor, years: Years, order: DateOrder): Date | null | undefined {
	const iso = /(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)/.exec(text);
	if (iso) return withYear(iso[1], Number(iso[2]) - 1, Number(iso[3]));
	// "5/1/2027" anywhere; "5/1" only after a word that leads a date or a weekday, so "1/2 Liter" and
	// "24/7" are no dates.
	const leads = [DATE_LEAD, ...DATE_WORDS.flatMap((words) => words.weekdays.flat())].join("|");
	const slashed = firstDate(text, years, [
		/(?<![\d/.])(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})(?![\d/])/g,
		new RegExp(`(?<![\\p{L}])(?:${leads})\\.?,?\\s+(\\d{1,2})\\/(\\d{1,2})()(?![\\d/])`, "gu"),
	]);
	if (slashed) {
		const [first, second] = [Number(slashed[1]), Number(slashed[2])];
		// A number above 12 cannot be the month, so it decides; only when both could be does the order.
		const dayFirst = first > 12 || (second <= 12 && order === "day-first");
		const [day, month] = dayFirst ? [first, second] : [second, first];
		return slashed[3] ? withYear(slashed[3], month - 1, day) : yearFor(month - 1, day);
	}
	// "16.1." and "16.1.2027" anywhere; "16.1" only after a word that leads a date, so "Version 1.2"
	// and "2.5 m" are no dates.
	const dotted = firstDate(text, years, [
		/(?<![\d.])(\d{1,2})\.(\d{1,2})\.(\d{4}|\d{2})?(?![\d.])/g,
		new RegExp(`(?<![\\p{L}])(?:${DATE_LEAD})\\s+(\\d{1,2})\\.(\\d{1,2})()(?![\\d.])`, "gu"),
	]);
	if (dotted) return dotted[3] ? withYear(dotted[3], Number(dotted[2]) - 1, Number(dotted[1])) : yearFor(Number(dotted[2]) - 1, Number(dotted[1]));
	for (const words of DATE_WORDS) {
		for (const [month, names] of words.months.entries()) {
			for (const name of names) {
				const dayFirst = new RegExp(`(?<!\\d)(\\d{1,2})\\.?\\s*${name}(?![\\p{L}])\\.?(?:\\s*(\\d{4}))?`, "u").exec(text);
				const monthFirst = new RegExp(`(?<![\\p{L}])${name}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?!\\d)(?:,?\\s*(\\d{4}))?`, "u").exec(text);
				const hit = dayFirst ?? monthFirst;
				if (hit) return hit[2] ? withYear(hit[2], month, Number(hit[1])) : yearFor(month, Number(hit[1]));
			}
		}
	}
	return undefined;
}

// A time: hours and minutes with a colon or a dot ("9.30" for "9:30", as ticket 01 saw).
const TIME = "\\d{1,2}[.:]\\d{2}";

const weekdayNames = (day: number): { full: string[]; short: string[] } => ({
	full: DATE_WORDS.map((words) => words.weekdays[day][0]),
	short: DATE_WORDS.flatMap((words) => words.weekdays[day].slice(1)),
});

/**
 * The text with every time before "Uhr" or "h" blanked out, so "bis 9.10 Uhr" is no 9 October. A
 * time right after a weekday ("Mo 9.30") needs no blanking: without its closing dot or a word such as
 * "bis" right before it, a dotted pair is never read as a date.
 */
function withoutTimes(text: string): string {
	return text.replace(new RegExp(`(?<![\\d.])${TIME}(?=\\s*(?:uhr|h)(?![\\p{L}]))`, "gu"), (time: string) => " ".repeat(time.length));
}

// Short weekdays that are words of their own when written small: "Wir lassen es so.", "do 2 h of training".
const SMALL_WORDS = /(?<!\p{L})(?:so|do|sun|sat|wed)(?!\p{L})/gu;
// "Fr. Müller" is a title. "Fr. Morgen" is Friday morning.
const TITLE_FR = /(?<!\p{L})Fr\.(?=\s+(?!(?:Früh|Morgen|Vormittag|Mittag|Nachmittag|Abend|Nacht)(?!\p{L}))\p{Lu})/gu;

/**
 * The weekday the text names. A full name anywhere; a short form ("Fr", "Di") only with a dot, after
 * a word such as "bis" or "by", or right before a time -- "do" and "so" are words of their own too, and
 * those count with a dot, a time or after "am" and "on" only when `written`, the text before it was
 * lower-cased, has a capital. "Fr." before a word with a capital counts only after a word such as "bis".
 */
function weekdayIn(text: string, written: string): number | null {
	const capital = written.replace(SMALL_WORDS, "_").toLowerCase();
	const untitled = written.replace(SMALL_WORDS, "_").replace(TITLE_FR, "_").toLowerCase();
	for (let day = 0; day < 7; day++) if (holdsAny(text, weekdayNames(day).full)) return day;
	for (let day = 0; day < 7; day++) {
		for (const short of weekdayNames(day).short) {
			const dotted = new RegExp(`(?<![\\p{L}])${short}\\.`, "u");
			const led = (words: readonly string[]) => new RegExp(`(?<![\\p{L}])(?:${words.join("|")})\\s+${short}(?![\\p{L}])`, "u");
			const timed = new RegExp(`(?<![\\p{L}])${short},?\\s+(?:${TIME}|\\d{1,2}\\s*(?:uhr|h)(?![\\p{L}]))`, "u");
			if (dotted.test(untitled) || led(SURE_BEFORE_DAY).test(text) || led(BEFORE_DAY).test(capital) || timed.test(capital)) return day;
		}
	}
	return null;
}

// "Morgen" as the morning, not as tomorrow.
const MORNING = /(?<!\p{L})(?:jeden|am|guten)\s+morgen(?!\p{L})/gu;

/** The day the text names relative to `anchor`, null for a word that names none, undefined when it holds no such word. */
function relative(written: string, anchor: Date): Date | null | undefined {
	const text = written.toLowerCase().replace(MORNING, " ");
	if (holdsAny(text, phrases("never"))) return null;
	// A named weekday wins over the day words: "Freitag Morgen" is Friday morning, not tomorrow.
	const weekday = weekdayIn(text, written);
	const nextMonday = addDays(anchor, 7 - ((anchor.getUTCDay() + 6) % 7));
	const nextWeek = holdsAny(text, phrases("nextWeek"));
	// "Next week Tuesday" is that day of next week, which runs from Monday to Sunday.
	if (weekday !== null && nextWeek) return addDays(nextMonday, (weekday + 6) % 7);
	// The next such day after the anchor: "bis Fr" written on a Friday is the Friday after.
	if (weekday !== null) return addDays(anchor, (weekday - anchor.getUTCDay() + 7) % 7 || 7);
	if (holdsAny(text, phrases("dayAfterTomorrow"))) return addDays(anchor, 2);
	if (holdsAny(text, phrases("today"))) return anchor;
	if (holdsAny(text, phrases("tomorrow"))) return addDays(anchor, 1);
	if (nextWeek) return fridayOf(nextMonday);
	if (holdsAny(text, phrases("thisWeek"))) return fridayOf(anchor);
	if (holdsAny(text, phrases("endOfMonth"))) return lastOfMonth(anchor.getUTCFullYear(), anchor.getUTCMonth());
	if (holdsAny(text, phrases("nextMonth"))) return lastOfMonth(anchor.getUTCFullYear(), anchor.getUTCMonth() + 1);
	for (const words of DATE_WORDS) {
		const numberWords = Object.keys(words.numbers).join("|");
		for (const unit of words.units) {
			// Three digits at most: a longer number is no span of days, and could name a day no calendar holds.
			const hit = new RegExp(`(?:^|\\s)(?:in|within|innerhalb)\\s+(\\d{1,3}|${numberWords})\\s+(?:${unit.words.join("|")})(?![\\p{L}])`, "u").exec(text);
			if (!hit) continue;
			const count = /^\d+$/.test(hit[1]) ? Number(hit[1]) : words.numbers[hit[1]];
			return addMonths(addDays(anchor, count * unit.days), count * unit.months);
		}
	}
	return undefined;
}

/**
 * The due date of a task line, as `YYYY-MM-DD`; null when its date words name no day ("31.2.",
 * "someday"), undefined when it holds none.
 *
 * `anchor` is the day relative words count from: the date at the top of the page, else the day the
 * plugin first saw it; null for a page that has neither, which then gets no due date from relative
 * words. An absolute date resolves without one: its year counts from `yearFrom` instead, a day that
 * stays the same on every rewrite of the page.
 */
export function dueDate(text: string, anchor: Date | null, yearFrom: Date, order: DateOrder): string | null | undefined {
	const from = anchor ?? yearFrom;
	// From the year before, for a task long overdue, to ten years ahead.
	const years: Years = [from.getUTCFullYear() - 1, from.getUTCFullYear() + 10];
	const date = absolute(searched(text), (month, day) => dueWithoutYear(month, day, from), years, order);
	if (date !== undefined) return date === null ? null : isoDay(date);
	const day = relative(text, from);
	if (day === undefined) return undefined;
	return day === null || anchor === null ? null : isoDay(day);
}

// The word a page's deadline stands behind, at the start of its line: what a template prints or a writer
// puts there. The rest of the line is the date.
const DEADLINE = /^[\s*_#]*(?:deadline|due(?:\s+date)?|fällig|frist|abgabe)(?!\p{L})[\s*_:–-]*(.+)$/iu;
// Every word a date is written with. Any other word makes the line a sentence: "Deadline for the report 5.1.".
const DATE_VOCABULARY = new Set(
	[
		...DATE_LEAD.split("|"),
		...DATE_WORDS.flatMap((words) => [...words.weekdays.flat(), ...words.months.flat(), ...words.units.flatMap((unit) => unit.words), ...Object.keys(words.numbers)]),
		...(["today", "tomorrow", "dayAfterTomorrow", "thisWeek", "nextWeek", "endOfMonth", "nextMonth"] as const).flatMap(phrases),
		"in within innerhalb st nd rd th uhr h",
	].flatMap((phrase) => phrase.split(" ")),
);

/** The date words of a line that gives a deadline, such as "Deadline 30/12", or null for any other line. */
function deadlineWords(line: string): string | null {
	const words = DEADLINE.exec(line)?.[1];
	if (words === undefined) return null;
	return (words.toLowerCase().match(/\p{L}+/gu) ?? []).every((word) => DATE_VOCABULARY.has(word)) ? words : null;
}

/**
 * The deadline written on a page for all its tasks, as `YYYY-MM-DD`, or null: the first line before any
 * signed line that holds a word such as "Deadline" and a date, and nothing else. `anchor` and `yearFrom`
 * as for {@link dueDate}.
 */
export function pageDeadline(lines: readonly string[], signed: (line: string) => boolean, anchor: Date | null, yearFrom: Date, order: DateOrder): string | null {
	for (const line of lines) {
		if (signed(line)) return null;
		const words = deadlineWords(line);
		// "by" leads the date, so "30/12" and "30.12" count as they do after that word on a task line.
		if (words !== null) return dueDate(`by ${words}`, anchor, yearFrom, order) ?? null;
	}
	return null;
}

/**
 * The numbers of a day written in a field printed for one, as a date the patterns above know, or "" for a
 * line that says anything else. Such a field holds a day and nothing more, so a mark read between its
 * numbers ("29. '12.") or a missing dot ("30. 12") is no reason to lose it, as it would be on any other line.
 */
function loneDay(text: string): string {
	const words = text.toLowerCase().match(/\p{L}+/gu) ?? [];
	const numbers = text.replace(/\p{L}+/gu, " ").match(/^\D*(\d{1,2})\D+(\d{1,2})(?:\D+(\d{4}|\d{2}))?\D*$/u);
	if (numbers === null || !words.every((word) => DATE_VOCABULARY.has(word))) return "";
	const [, first, second, year = ""] = numbers;
	return text.includes(".") ? `${first}.${second}.${year}` : `by ${first}/${second}${year && `/${year}`}`;
}

/** The deadline written in the field a template prints for it; otherwise as {@link pageDeadline}. */
export function deadlineField(text: string, anchor: Date | null, yearFrom: Date, order: DateOrder): string | null {
	const due = dueDate(`by ${text}`, anchor, yearFrom, order);
	return due === undefined ? (dueDate(loneDay(text), anchor, yearFrom, order) ?? null) : due;
}

/** The date written in the field a template prints for the page's day; otherwise as {@link writtenDate}. */
export function dateField(text: string, seen: Date, order: DateOrder): Date | null {
	const date = dateOn(text, seen, order);
	return date === undefined ? (dateOn(loneDay(text), seen, order) ?? null) : date;
}

/** The day a line of a page is dated with. */
function dateOn(line: string, seen: Date, order: DateOrder): Date | null | undefined {
	return absolute(searched(line), (month, day) => writtenBefore(month, day, seen), [FIRST_PAGES, seen.getUTCFullYear() + 1], order);
}

/** How many lines at the top of a page may hold its date, before the first signed line. */
const TOP_LINES = 3;
/** The year the first reMarkable came out: no page is dated earlier. */
const FIRST_PAGES = 2017;

/**
 * The date written at the top of a page: the first absolute date on its first non-empty lines before
 * any signed line, or null. `seen` gives a date written without a year its year. The page's deadline
 * ({@link pageDeadline}) is no day it was written on.
 */
export function writtenDate(lines: readonly string[], signed: (line: string) => boolean, seen: Date, order: DateOrder): Date | null {
	let read = 0;
	for (const line of lines) {
		if (line.trim() === "" || deadlineWords(line) !== null) continue;
		if (signed(line) || read === TOP_LINES) return null;
		read++;
		const date = dateOn(line, seen, order);
		if (date) return date;
	}
	return null;
}
