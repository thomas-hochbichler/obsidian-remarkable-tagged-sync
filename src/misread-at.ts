// An @ the managed model reads for a small a drawn with a second loop: "@action" for "action", "@gnula"
// for "agenda" (Actions spec, measurement gate).
//
// The @ alone does not tell a misread a from a real one, and the letter after it is often lost. So the
// page is read a second time without an @ to write, and only the doubtful words are taken from it.

/** Whether a line holds an @ before a small letter anywhere but at its start: every such @ measured was an a. */
export function holdsDoubtfulAt(text: string): boolean {
	return /\S[ \t]+@\p{Ll}/u.test(text);
}

/**
 * The first reading with each doubtful word replaced by the word at its place in the second, when that one
 * starts with an a. A line whose words do not pair up stays as first read, and so does a page whose lines
 * do not.
 */
export function withoutMisreadAt(first: string, second: string): string {
	const lines = first.split("\n");
	const others = second.split("\n");
	if (others.length !== lines.length) return first;
	return lines
		.map((line, at) => {
			const words = line.split(" ");
			const read = others[at].split(" ");
			if (read.length !== words.length) return line;
			const start = words.findIndex((word) => word !== "");
			return words.map((word, i) => (i > start && /^@\p{Ll}/u.test(word) && /^a/iu.test(read[i]) ? read[i] : word)).join(" ");
		})
		.join("\n");
}
