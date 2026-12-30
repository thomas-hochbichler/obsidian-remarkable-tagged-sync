// An @ the managed model reads for a small a drawn with a second loop: "@action" for "action", "@gnula"
// for "agenda" (Actions spec, measurement gate).
//
// The @ alone does not tell a misread a from a real one, and the letter after it is often lost. So the
// page is read a second time without an @ to write, and only the doubtful words are taken from it.

/** Whether a word starts with an @ before a small letter: every such @ measured was an a. */
const DOUBTFUL = /(?<!\S)@\p{Ll}/u;

/** The signs and the box a line starts with. An @ is none of them here, as it may be the misread a. */
const LINE_START = /^\s*(?:- \[[ xX]\] |[^\p{L}\p{N}\s@]+\s+)*/u;

export function holdsDoubtfulAt(text: string): boolean {
	return DOUBTFUL.test(text);
}

/**
 * The first reading with each doubtful word replaced by the word at its place in the second, when that one
 * starts with an a. A line whose words do not pair up stays as first read, and so does a page whose lines
 * do not.
 *
 * What a line starts with is not compared: an @ read at the start of a line took the place of its box, so a
 * line corrected there starts as the second reading has it, unless the first saw a box or a sign too.
 */
export function withoutMisreadAt(first: string, second: string): string {
	const lines = first.split("\n");
	const others = second.split("\n");
	if (others.length !== lines.length) return first;
	return lines
		.map((line, at) => {
			const start = LINE_START.exec(line)![0];
			const otherStart = LINE_START.exec(others[at])![0];
			const words = line.slice(start.length).split(" ");
			const read = others[at].slice(otherStart.length).split(" ");
			if (read.length !== words.length) return line;
			const corrected = words.map((word, i) => (DOUBTFUL.test(word) && /^a/iu.test(read[i]) ? read[i] : word));
			return (start.trim() === "" && corrected[0] !== words[0] ? otherStart : start) + corrected.join(" ");
		})
		.join("\n");
}
