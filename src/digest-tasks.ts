// Which margin notes of a digest are tasks, and stand in the note under Actions alone.
//
// The digest and Actions read the same handwriting separately, so the two readings differ by a letter or a
// word, and nothing says which note a task came from but its words. A wrong guess in one direction shows a
// line twice, in the other it takes a thought out of the note: when in doubt, the note stays. Zotero and
// Readwise have no Actions, so they get the digest whole. See `docs/specs/actions-from-signs.md`.

import type { DigestNote, DigestPage } from "./digest-builder";
import { levenshtein } from "./levenshtein";
import { taskParts } from "./note-tasks";

/** How far apart two readings of one note may be, as a share of the longer. */
const NOTE_SHARE = 1 / 3;
/** The same for one word of it. */
const WORD_SHARE = 0.4;
/** So many letters more than the task has in their place are words of their own. */
const MORE_LETTERS = 3;
/** The rows of one task that the digest may have taken for notes of their own. */
const MAX_ROWS = 3;

/** The words and numbers of a text. A zero on its own is the circle of an event, misread. */
const wordsOf = (text: string): string[] => (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => word !== "0");
const isNumber = (word: string): boolean => /\d/u.test(word);

/** Whether two words may be one read twice. A number is read as it is or is another one. */
function sameWord(a: string, b: string): boolean {
	return a === b || (!isNumber(a + b) && levenshtein(a, b) <= WORD_SHARE * Math.min(a.length, b.length));
}

/**
 * Whether `note` says something its `tasks` do not: a number they lack, or words where they have none. A word
 * read quite differently has another in its place.
 */
function saysMore(note: readonly string[], tasks: readonly string[]): boolean {
	let at = 0;
	let unmatched: string[] = [];
	const more = (inPlace: readonly string[]): boolean => unmatched.some(isNumber) || unmatched.join("").length - inPlace.join("").length >= MORE_LETTERS;
	for (const word of note) {
		const next = tasks.findIndex((other, i) => i >= at && sameWord(word, other));
		if (next === -1) {
			unmatched.push(word);
			continue;
		}
		if (more(tasks.slice(at, next))) return true;
		unmatched = [];
		at = next + 1;
	}
	return more(tasks.slice(at));
}

/** The note next below another in the same margin. */
function below({ rect }: DigestNote, notes: readonly DigestNote[]): DigestNote | undefined {
	if (rect === null) return undefined;
	return notes
		.flatMap((note) => (note.rect !== null && note.rect.y < rect.y && note.rect.x < rect.x + rect.width && rect.x < note.rect.x + note.rect.width ? [{ note, y: note.rect.y }] : []))
		.sort((a, b) => b.y - a.y)[0]?.note;
}

/** Each note alone, and with the ones below it. */
function rowsOf(notes: readonly DigestNote[]): DigestNote[][] {
	return notes.flatMap((first) => {
		const runs = [[first]];
		for (let next = below(first, notes); next !== undefined && runs.length < MAX_ROWS; next = below(next, notes)) runs.push([...runs[runs.length - 1], next]);
		return runs;
	});
}

/** Notes, and the tasks next to each other on their page, `from` to `to`, that they may be. */
interface Match {
	readonly notes: readonly DigestNote[];
	readonly from: number;
	readonly to: number;
	readonly apart: number;
}

function matchesOf(notes: readonly DigestNote[], tasks: readonly string[][]): Match[] {
	const own = notes.map(({ text }) => wordsOf(text));
	if (own.some((words) => words.length === 0)) return [];
	const letters = own.flat().join("");
	return tasks.flatMap((_, from) =>
		// Several notes are the rows of one task, one note may be several tasks.
		(notes.length > 1 ? [tasks[from]] : tasks.slice(from)).flatMap((__, count): Match[] => {
			const words = tasks.slice(from, from + count + 1).flat();
			const theirs = words.join("");
			const longer = Math.max(letters.length, theirs.length);
			if (Math.abs(letters.length - theirs.length) > NOTE_SHARE * longer || saysMore(own.flat(), words)) return [];
			const apart = levenshtein(letters, theirs) / longer;
			return apart > NOTE_SHARE ? [] : [{ notes, from, to: from + count, apart }];
		}),
	);
}

/** The notes that are tasks of their page. A task is written once, so each goes to the closest. */
function taskNotes(notes: readonly DigestNote[], tasks: readonly string[][]): Set<DigestNote> {
	const found = new Set<DigestNote>();
	const taken = new Set<number>();
	for (const match of rowsOf(notes).flatMap((rows) => matchesOf(rows, tasks)).sort((a, b) => a.apart - b.apart)) {
		const run = Array.from({ length: match.to - match.from + 1 }, (_, i) => match.from + i);
		if (match.notes.some((note) => found.has(note)) || run.some((at) => taken.has(at))) continue;
		for (const note of match.notes) found.add(note);
		for (const at of run) taken.add(at);
	}
	return found;
}

/**
 * The pages of a digest without the margin notes that `tasks` lists: the task lines of the note's Actions
 * block, each as its page gave it, so a ticked or reworded task still counts and a deleted one does not. A
 * note stays when it says more than its tasks. So does a page added on the tablet, which the digest
 * holds as a transcript. Null when every note stays.
 */
export function withoutTasks(pages: readonly DigestPage[], tasks: readonly string[]): DigestPage[] | null {
	const parts = tasks.map(taskParts);
	const gone = new Set(
		pages.flatMap((page) => {
			const onPage = parts.filter(({ link }) => link?.page === page.embedPage).map(({ text }) => wordsOf(text));
			return [...taskNotes([...page.notes, ...page.highlights.flatMap(({ notes }) => notes)].filter(({ wholePage }) => wholePage !== true), onPage)];
		}),
	);
	if (gone.size === 0) return null;
	const left = <N extends DigestNote>(notes: readonly N[]): N[] => notes.filter((note) => !gone.has(note));
	return pages.map((page) => ({ ...page, notes: left(page.notes), highlights: page.highlights.map((highlight) => ({ ...highlight, notes: left(highlight.notes) })) }));
}
