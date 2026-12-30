import { describe, expect, it } from "vitest";
import type { DigestHighlight, DigestNote, DigestPage } from "./digest-builder";
import { withoutTasks } from "./digest-tasks";

const note = (text: string, over: Partial<DigestNote> = {}): DigestPage["notes"][number] => ({
	id: `nt-${text}`,
	key: `p:${text}`,
	anchor: { kind: "page" },
	text,
	region: null,
	rect: null,
	top: 0,
	section: null,
	...over,
});
const page = (notes: DigestPage["notes"], embedPage = 1, highlights: DigestHighlight[] = []): DigestPage => ({ pageLabel: "1", embedPage, source: null, highlights, notes });
const task = (text: string, embedPage = 1): string => `- [ ] ${text} [[a.pdf#page=${embedPage}|Page ${embedPage}]] #tag 📅 2026-12-31`;

/** The texts of the notes that stay beside those tasks. */
const left = (texts: string[], ...tasks: string[]): string[] => withoutTasks([page(texts.map((text) => note(text)))], tasks)?.[0].notes.map(({ text }) => text) ?? texts;

describe("withoutTasks", () => {
	it("leaves out a note that is a task, with or without its sign and read a few letters off", () => {
		expect(left(["• Prüfe VPS Server auf Lücke"], task("Prüfe VPS Server auf Lücke"))).toEqual([]);
		expect(left(["Prüfe VPS auf Lüdte"], task("Prüfe VPS auf Lädre"))).toEqual([]);
		expect(left(["X quelle  prüfen."], task("Quelle prüfen"))).toEqual([]);
		expect(left(["OK"], task("ok"))).toEqual([]);
		// The circle of an event, read as a number.
		expect(left(["0 Konzert So 17:00"], task("Konzert So 17:00"))).toEqual([]);
	});

	// Measured on 2026-12-30: one of the two readings often gets one word quite wrong.
	it("leaves out a note with one word read quite differently in its task", () => {
		expect(left(["× Ordner für 2025 anlegen"], task("Ordner für 2025 entgegen"))).toEqual([]);
	});

	it("leaves out the rows of one task that the digest took for notes of their own, and only where they stand below each other", () => {
		const row = (text: string, x: number, y: number) => note(text, { rect: { x, y, width: 60, height: 10 } });
		const rows = [row("o Lunch with", 500, 400), row("ein Gedanke", 20, 390), row("Omar 12:30", 505, 380)];
		expect(withoutTasks([page(rows)], [task("Lunch with Omar 12:30")])?.[0].notes).toEqual([rows[1]]);
		// Three rows, whatever order the digest has them in, and a thought below them.
		const three = [row("ein Gedanke", 500, 340), row("im Verein", 500, 360), row("• Oktoberfest", 500, 400), row("vorbereiten", 500, 380)];
		expect(withoutTasks([page(three)], [task("Oktoberfest vorbereiten im Verein")])?.[0].notes).toEqual([three[0]]);
		expect(withoutTasks([page([rows[0], row("Omar 12:30", 20, 380)])], [task("Lunch with Omar 12:30")])).toBeNull();
		expect(withoutTasks([page([rows[0], note("Omar 12:30")])], [task("Lunch with Omar 12:30")])).toBeNull();
	});

	it("keeps a thought, a note with a thought beside its task, and one that says less than the task", () => {
		expect(left(["Interessanter Gedanke"], task("Quelle prüfen"))).toEqual(["Interessanter Gedanke"]);
		expect(left(["• Quelle prüfen Idee"], task("Quelle prüfen"))).toEqual(["• Quelle prüfen Idee"]);
		expect(left(["Quelle"], task("Quelle prüfen bis Freitag"))).toEqual(["Quelle"]);
	});

	it("keeps a note with another number than the task, and one that could not be read", () => {
		expect(left(["Kapitel 3 lesen"], task("Kapitel 4 lesen"))).toEqual(["Kapitel 3 lesen"]);
		expect(left(["", "•"], task("Quelle prüfen"))).toEqual(["", "•"]);
	});

	it("leaves out one note for several tasks written below each other, and keeps it when one line is no task", () => {
		const tasks = [task("Milch kaufen"), task("Holz bestellen"), task("Beton gießen"), task("Nägel holen")];
		expect(left(["• Holz bestellen • Beton gießen"], ...tasks)).toEqual([]);
		expect(left(["• Milch kaufen • Holz bestellen Idee • Beton gießen • Nägel holen"], ...tasks)).toHaveLength(1);
	});

	it("takes each task for one note, the closest", () => {
		expect(left(["Quelle prufen", "• Quelle prüfen"], task("Quelle prüfen"))).toEqual(["Quelle prufen"]);
		expect(left(["• Quelle prüfen", "• Quelle prüfen"], task("Quelle prüfen"), task("Quelle prüfen"))).toEqual([]);
	});

	it("looks for a task on the note's own page alone, and at no task without a page", () => {
		const pages = [page([note("• Quelle prüfen")], 1), page([note("• Quelle prüfen")], 2)];
		expect(withoutTasks(pages, [task("Quelle prüfen", 2)])!.map(({ notes }) => notes.length)).toEqual([1, 0]);
		expect(withoutTasks(pages, ["- [ ] Quelle prüfen"])).toBeNull();
	});

	it("leaves out a note beside a highlight and keeps the highlight", () => {
		const highlight: DigestHighlight = { id: "hl-1", key: "p:1", sentence: "A sentence.", rects: [], marked: [], tool: "marker", color: null, notes: [note("• Quelle prüfen"), note("ein Gedanke")], section: null, top: 0 };
		const [{ highlights }] = withoutTasks([page([], 1, [highlight])], [task("Quelle prüfen")])!;
		expect(highlights).toEqual([{ ...highlight, notes: [highlight.notes[1]] }]);
	});

	it("keeps a page added on the tablet whole", () => {
		const pages = [page([note("• Quelle prüfen", { wholePage: true })])];
		expect(withoutTasks(pages, [task("Quelle prüfen")])).toBeNull();
	});
});
