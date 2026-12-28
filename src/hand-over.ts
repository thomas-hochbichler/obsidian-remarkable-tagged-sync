import type { NoteStore } from "./note-builder";
import type { Scheduler } from "./scheduler";

/**
 * How one instance of the plugin hands `data.json` to the next.
 *
 * Obsidian does not end a run with its plugin, and after a reload or an update the next instance owns
 * `data.json`: an old run that went on saved its old index over the new one, and the notes synced since
 * were written a second time (2026-12-28). So an unloaded instance neither saves nor writes a note.
 *
 * With one exception. A note is on disk before its row is saved, and Zotero's pass and the frontmatter
 * come in between. Cut off there, a new note would be written twice and an existing one taken for a hand
 * edit for good. So a note already written is finished, up to the save of its row, and the next instance
 * waits for that before it reads `data.json`.
 */

/** The longest the next instance waits. A Zotero dialog of the old one may be open, with nobody there to answer it. */
const LONGEST_WAIT_MS = 60_000;

interface Leaving {
	finished: Promise<void>;
	/** Ends the old instance's right to write before it has finished, and `finished` with it. */
	end(): void;
}

/** On the app, not in this module: a reloaded plugin is a new module, and the app is what both instances share. */
const LEAVING = Symbol.for("tagged-sync-leaving");
type App = object & { [LEAVING]?: Leaving };

export class HandOver {
	private left = false;
	/** True while a note is on disk, or on its way there, whose row is not saved yet. */
	private rowOwed = false;
	private finish: () => void = () => undefined;

	constructor(private readonly app: object) {}

	/** Set for good once the plugin is unloaded. A run ends at its next boundary then, and says nothing more. */
	get unloaded(): boolean {
		return this.left;
	}

	mayWrite(): boolean {
		return !this.left || this.rowOwed;
	}

	/** The rows of every note written so far are saved, or the run that owed them is over. */
	rowsSaved(): void {
		this.rowOwed = false;
		this.finish();
	}

	unload(): void {
		this.left = true;
		if (!this.rowOwed) return;
		(this.app as App)[LEAVING] = { finished: new Promise((resolve) => (this.finish = resolve)), end: () => this.rowsSaved() };
	}

	/** `store`, refusing once unloaded: the row that says the plugin owns the note could not be saved. */
	guard(store: NoteStore): NoteStore {
		const claim = () => {
			if (!this.mayWrite()) throw new Error("Tagged Sync was turned off during this run.");
			this.rowOwed = true;
		};
		return {
			...store,
			write: async (path, content) => {
				claim();
				await store.write(path, content);
			},
			move: async (fromPath, toPath) => {
				claim();
				await store.move(fromPath, toPath);
			},
		};
	}
}

/** Waits until an instance unloaded in the middle of a note has saved that note's row. At once where there is none. */
export async function previousInstanceDone(app: object, scheduler: Scheduler): Promise<void> {
	const shared = app as App;
	const leaving = shared[LEAVING];
	if (leaving === undefined) return;
	const timer = scheduler.setTimeout(() => leaving.end(), LONGEST_WAIT_MS);
	await leaving.finished;
	scheduler.clearTimeout(timer);
	if (shared[LEAVING] === leaving) delete shared[LEAVING];
}
