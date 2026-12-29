// The local model backend, with the subprocess injected (managed-local-llm-ocr spec §3, §8).
//
// Everything that decides what a unit's transcript and status become lives here and is testable
// without a 5.5 GB model; `local-ocr-runtime.ts` is the half that spawns `llama-mtmd-cli`.

import { pageParts, partText, transcriptionPrompt } from "./llm-transcript";
import type { ModelGeneration } from "./local-model-artefacts";
import { recordPageDuration, startTimingsFor } from "./local-model-settings";
import { holdsDoubtfulAt, withoutMisreadAt } from "./misread-at";
import type { BackendSettings } from "./ocr-registry";
import { type OcrBackend, type OcrFraming, ocrImage, type OcrPageResult, type OcrResult, type RecognizeOptions, type SignKeeping, unitStatus } from "./ocr-backend";
import type { RmPage } from "./rm-parser";

/**
 * What one page's invocation came back as.
 *
 * The two failure kinds are not cosmetic: §8.2 maps them to different unit outcomes, and telling them
 * apart is what stops a healthy runtime's one bad page from costing the other 39.
 */
export type LocalPageOutcome =
	| { kind: "text"; text: string; durationMs: number }
	/** The runtime ran and this page did not come out. The next page is still worth trying. */
	| { kind: "page-failed"; message: string }
	/** The runtime cannot run here at all: spawn failure, immediate exit, a missing DLL, a deleted binary. */
	| { kind: "runtime-broken"; message: string };

/**
 * Runs one page image through the model with the given prompt; `signs` when the page is read for Actions
 * (`pageArgs`), `withoutAt` to rule out an @ after a space (`misread-at.ts`). Never throws -- every
 * failure is one of the outcomes.
 */
export type LocalPageRunner = (image: Uint8Array, prompt: string, signs: boolean, withoutAt?: boolean) => Promise<LocalPageOutcome>;

/** What one finished `llama-mtmd-cli` process left behind, as {@link classifyRun} needs to read it. */
export interface FinishedRun {
	/** Exit status, or null when the process was killed rather than exiting on its own. */
	code: number | null;
	/** True when the page timer killed it. A timeout is a slow page, never a broken runtime. */
	timedOut: boolean;
	stdout: string;
	stderr: string;
	/** Re-checked *after* the run: antivirus can take the engine between two pages of one sync (§5.7). */
	executablePresent: boolean;
}

/**
 * Which of §8.2's cases a finished process is.
 *
 * Pure, and split out of the spawn layer for one reason: **the release gate found this wrong.** A page
 * that hit the ten-minute timer was being read as case 1, which discards the whole document, remembers
 * the runtime as broken and returns `unavailable` for every further unit of the sync -- from one slow
 * page. §8.2 case 1 is *"immediate exit with no output"*; a process that ran for ten minutes is the
 * plainest possible case 2, *"one page fails while the runtime is healthy"*, and the six pages this run
 * had already transcribed were the proof of the health.
 */
export function classifyRun(run: FinishedRun): LocalPageOutcome {
	if (run.code === 0 && !run.timedOut) return { kind: "text", text: run.stdout, durationMs: 0 };
	// Checked before anything else about the exit: a dead process with the binary gone underneath it is
	// §5.7's removed engine whatever its exit status looked like.
	if (!run.executablePresent) return { kind: "runtime-broken", message: "the transcription engine was removed while it ran" };
	if (run.timedOut) return { kind: "page-failed", message: "the page took longer than ten minutes and was given up on" };
	// Exit code 1 with nothing on stdout is the shape of a runtime that cannot run here at all -- a
	// missing MSVC redistributable fails exactly this silently.
	if (run.stdout.trim() === "") {
		return { kind: "runtime-broken", message: `the engine exited with ${run.code}: ${run.stderr.trim().split("\n").pop() ?? "no output"}` };
	}
	return { kind: "page-failed", message: `the engine exited with ${run.code}` };
}

export interface LocalOcrOptions {
	runPage: LocalPageRunner;
	/** The generation this install resolved to; its weights' hash becomes the backend's fingerprint. */
	generation: ModelGeneration;
	/**
	 * The backend's own blob from `data.json`, live rather than a copy: page durations are written
	 * through it and the plugin's next save carries them (§7.3's rolling mean).
	 */
	settings: BackendSettings;
	/**
	 * Called once when the runtime turns out not to run here, so the setup card can say so instead of
	 * showing a healthy "ready" over a backend that transcribed nothing all sync.
	 *
	 * Session-scoped by construction: the adapter is rebuilt per sync and this is not written to disk
	 * (§5.5), so the next sync probes again rather than inheriting a verdict.
	 */
	onRuntimeFailure?: (message: string) => void;
}

// Returned only for an empty page set, where one entry per input page is zero entries.
const SKIPPED: OcrResult = { status: "skipped", pages: [], text: "", confidence: null };

/**
 * One `llama-mtmd-cli` spawn per page, strictly sequential, nothing kept alive between pages or
 * between syncs (§8.3).
 *
 * Model load is only ~1.9 s of 14.9 s, so a resident `llama-server` would buy ~13 % for the price of
 * holding 13.43 GB (16.64 GB on Windows) resident while the user is doing something else. Sequential
 * because two concurrent processes are 27 GB -- the same arithmetic that produced §5.4's lock.
 */
export class LocalOcrBackend implements OcrBackend {
	readonly id = "local" as const;
	/** Costs no money by construction: it never leaves the machine. */
	readonly metered = false;
	/**
	 * The hash of the weights **this install actually runs**, which is not a constant any more: two
	 * generations ship and an install keeps the one it has (`chooseGeneration`). Reading it off the
	 * chosen generation is what makes the transcript store discard itself when a user moves to the
	 * newer model -- a constant would have gone on claiming the old model's transcripts were current.
	 */
	readonly fingerprint: string;
	/** The chosen generation's own answer: only the 8B was measured to keep the signs. */
	readonly keepsSigns: SignKeeping;
	/** The generation's own name, as the settings card shows it. */
	readonly model: string;
	/** Read for one thing only: whether this model wants a very tall page cut before it sees it. */
	private readonly generation: ModelGeneration;
	private readonly runPage: LocalPageRunner;
	private readonly settings: BackendSettings;
	private readonly onRuntimeFailure: (message: string) => void;
	/**
	 * Session-scoped and deliberately not on disk (§5.5): the runtime being broken is a fact about this
	 * run, not a property of the directory. The adapter is rebuilt per sync, so the next one probes
	 * again.
	 */
	private runtimeBroken = false;

	constructor(options: LocalOcrOptions) {
		this.generation = options.generation;
		this.fingerprint = `local:${options.generation.artefacts[0].sha256}`;
		this.model = options.generation.label;
		this.keepsSigns = options.generation.keepsSigns;
		this.runPage = options.runPage;
		this.settings = options.settings;
		this.onRuntimeFailure = options.onRuntimeFailure ?? (() => undefined);
	}

	async recognize(pages: RmPage[], onPage?: () => void, framing: OcrFraming = "page", options?: RecognizeOptions): Promise<OcrResult> {
		if (pages.length === 0) return SKIPPED;
		// Case 1, remembered: without this it is 39 more pages of fans for 39 identical failures.
		// `retryable` here too: every digest after the first one in the run gets this answer, and
		// without it their margin notes would wait for a new model rather than for a repaired engine.
		if (this.runtimeBroken) return { status: "unavailable", pages: null, text: "", confidence: null, retryable: true };

		// One entry per input page, in input order -- this backend already reads one page at a time, so
		// the boundary is a fact about the loop rather than something to reconstruct.
		const pageResults: OcrPageResult[] = [];
		const warnings: string[] = [];
		for (const page of pages) {
			// Typed text is not on the image -- the rasterizer draws ink -- and it must not go through the
			// model either, being exact already. `pageParts` says where it belongs among the ink, and hands
			// back the runs of ink to read as scenes of their own, or the fields of a form; a page with
			// neither is one part and one invocation, as every page was before.
			const read: string[] = [];
			let pageFailed = false;

			for (const part of pageParts(page, framing, options, { splitTall: this.generation.splitsTallPages })) {
				if (part.kind === "typed") {
					read.push(part.text);
					continue;
				}
				const asked = [ocrImage(part.scene, framing, options), transcriptionPrompt(framing, options, part.scene), framing === "page" && options?.actions === true] as const;
				const outcome = await this.runPage(...asked);

				if (outcome.kind === "runtime-broken") {
					this.runtimeBroken = true;
					this.onRuntimeFailure(outcome.message);
					// Nothing already read is kept, and `pages` stays null rather than reporting the prefix:
					// the sync skips a document whose device-side hash is unchanged, so half a transcript
					// written now is half a transcript forever (§8.1). `retryable`: a repaired engine keeps
					// its fingerprint, so a digest's margin notes are tried again on the hour, as for a
					// server that was off (`SyncIndexRow.ocrRetry`).
					return { status: "unavailable", pages: null, text: "", confidence: null, warnings: [`the transcription engine stopped: ${outcome.message}`], retryable: true };
				}
				if (outcome.kind === "page-failed") {
					// Vision keeps the other pages and says nothing; this backend keeps them and says so,
					// because under §8.1 a silently lost page is a permanently lost one. The warning stays
					// alongside the per-page status: one feeds "Copy diagnostics", the other feeds the note.
					// Not numbered: a position here counts the pages this call was handed -- the changed ones,
					// minus those the store already had -- so "page 2" was the second page sent, not the note's.
					warnings.push(`${framing === "note" ? "a margin note" : "a page"} could not be transcribed: ${outcome.message}`);
					pageFailed = true;
					break;
				}

				// Pages only: the window estimates what a page costs, and a margin note is a few words that
				// take a thirtieth of that -- thirty of them made a long re-transcribe look like minutes.
				if (framing !== "note") {
					startTimingsFor(this.settings, this.generation.dir);
					recordPageDuration(this.settings, outcome.durationMs);
				}
				let text = outcome.text.trim();
				if (this.generation.spacedAtToken !== null && holdsDoubtfulAt(text)) {
					// The first reading stands when the second fails, whatever the reason: a runtime that broke
					// says so on the next page.
					const second = await this.runPage(...asked, true);
					if (second.kind === "text") text = withoutMisreadAt(text, second.text.trim());
				}
				text = partText(part, text);
				if (text !== "") read.push(text);
			}

			// A page that failed is still a page that is over, so the bar moves on it too -- once per
			// page, whatever it cost in invocations. Only the runtime-broken exit above skips the tick,
			// and it abandons the whole unit anyway.
			onPage?.();
			if (pageFailed) {
				pageResults.push({ status: "failed", text: "" });
				continue;
			}

			const pageTranscript = read.join("\n\n");
			pageResults.push(pageTranscript !== "" ? { status: "ok", text: pageTranscript } : { status: "skipped", text: "" });
		}

		const text = pageResults
			.filter((page) => page.status === "ok")
			.map((page) => page.text)
			.join("\n\n");
		return { status: unitStatus(pageResults), pages: pageResults, text, confidence: null, ...(warnings.length > 0 ? { warnings } : {}) };
	}
}
