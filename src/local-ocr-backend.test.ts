import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Platform } from "../tests/stubs/fake-obsidian";
import { DOT, FALLING, pageOf, RISING, WORDS } from "../tests/support/crossed-dot-page";
import { FIELDS_PAGE, FORM_PAGE, WRITTEN } from "../tests/support/form-page";
import { MODEL_GENERATIONS } from "./local-model-artefacts";
import { isLocalModelBusy, pageArgs } from "./local-ocr-runtime";
import { writeLock } from "./local-model-runtime";
import type { LocalModelPaths } from "./local-model-store";
import { classifyRun, type FinishedRun, LocalOcrBackend, type LocalPageOutcome } from "./local-ocr-backend";
import { ENOUGH_PAGES_TO_MEASURE, readLocalModelSettings } from "./local-model-settings";
import { ACTIONS_TRANSCRIPTION_PROMPT, NOTE_TRANSCRIPTION_PROMPT, TRANSCRIPTION_PROMPT, transcriptionPrompt } from "./llm-transcript";
import { ocrImage } from "./ocr-backend";
import type { RmPage } from "./rm-parser";

/** A page with one stroke, which is all the rasterizer needs to produce an image. */
function page(typed?: string): RmPage {
	return {
		layers: [
			{
				id: "l",
				name: null,
				strokes: [
					{
						penType: 2,
						color: 0,
						width: 2,
						points: [
							{ x: 0, y: 0, speed: 0, direction: 0, width: 2, pressure: 1 },
							{ x: 10, y: 10, speed: 0, direction: 0, width: 2, pressure: 1 },
						],
					},
				],
			},
		],
		...(typed === undefined
			? {}
			: { text: { posX: -468, posY: 234, width: 936, runs: [{ id: "1:10", text: typed, deleted: 0 }], styles: new Map() } }),
	} as unknown as RmPage;
}

function textOutcome(text: string, durationMs = 14_900): LocalPageOutcome {
	return { kind: "text", text, durationMs };
}

function backendOver(outcomes: LocalPageOutcome[], blob: Record<string, unknown> = {}) {
	const runPage = vi.fn(async () => outcomes.shift() ?? textOutcome(""));
	return { backend: new LocalOcrBackend({ runPage, settings: blob , generation: MODEL_GENERATIONS[0] }), runPage, blob };
}

describe("LocalOcrBackend", () => {
	it("reads a margin note as a note: with quiet space around the ink, and the note prompt", async () => {
		const { backend, runPage } = backendOver([textOutcome("Nachfragen")]);
		await backend.recognize([page()], undefined, "note");
		expect(runPage).toHaveBeenCalledWith(ocrImage(page(), "note"), NOTE_TRANSCRIPTION_PROMPT, false);
	});

	/** A note goes alone, so the page index is always 1 -- which named the wrong page of the PDF. */
	it("says a margin note, not page 1, when a note fails", async () => {
		const { backend } = backendOver([{ kind: "page-failed", message: "exit 1" }]);
		const result = await backend.recognize([page()], undefined, "note");
		expect(result.warnings).toEqual(["a margin note could not be transcribed: exit 1"]);
	});

	it("reads a page with the page prompt, as before", async () => {
		const { backend, runPage } = backendOver([textOutcome("text")]);
		await backend.recognize([page()]);
		expect(runPage).toHaveBeenCalledWith(ocrImage(page()), TRANSCRIPTION_PROMPT, false);
	});

	it("reads a page with the Actions prompt when the run asks for it", async () => {
		const { backend, runPage } = backendOver([textOutcome("• Fundament ausmessen")]);
		await backend.recognize([page()], undefined, "page", { actions: true });
		expect(runPage).toHaveBeenCalledWith(ocrImage(page()), ACTIONS_TRANSCRIPTION_PROMPT, true);
	});

	// Both go on to Zotero and Readwise and are read as with Actions off, so the run must be the same too.
	it("runs an added page or a margin note as without Actions, even when the run asks for them", async () => {
		const { backend, runPage } = backendOver([textOutcome("text"), textOutcome("text")]);
		await backend.recognize([page()], undefined, "added-page", { actions: true });
		await backend.recognize([page()], undefined, "note", { actions: true });
		expect(runPage).toHaveBeenNthCalledWith(1, ocrImage(page(), "added-page"), TRANSCRIPTION_PROMPT, false);
		expect(runPage).toHaveBeenNthCalledWith(2, ocrImage(page(), "note"), NOTE_TRANSCRIPTION_PROMPT, false);
	});

	it("shows the model a crossed-out dot as a cross alone when the run asks for Actions, and as drawn otherwise", async () => {
		const { backend, runPage } = backendOver([textOutcome("X text"), textOutcome("text"), textOutcome("text")]);
		const drawn = pageOf(DOT, FALLING, RISING, WORDS);
		await backend.recognize([drawn], undefined, "page", { actions: true });
		await backend.recognize([drawn]);
		await backend.recognize([drawn], undefined, "added-page", { actions: true });
		expect(ocrImage(drawn)).not.toEqual(ocrImage(pageOf(FALLING, RISING, WORDS)));
		expect(runPage).toHaveBeenNthCalledWith(1, ocrImage(pageOf(FALLING, RISING, WORDS)), ACTIONS_TRANSCRIPTION_PROMPT, true);
		expect(runPage).toHaveBeenNthCalledWith(2, ocrImage(drawn), TRANSCRIPTION_PROMPT, false);
		expect(runPage).toHaveBeenNthCalledWith(3, ocrImage(drawn), TRANSCRIPTION_PROMPT, false);
	});

	it("shows the model a page's template and asks about it as a form when the run asks for Actions, and never otherwise", async () => {
		const { backend, runPage } = backendOver([textOutcome("- [ ] text"), textOutcome("text"), textOutcome("text")]);
		await backend.recognize([FORM_PAGE], undefined, "page", { actions: true });
		await backend.recognize([FORM_PAGE]);
		await backend.recognize([FORM_PAGE], undefined, "note", { actions: true });
		const shown = ocrImage(FORM_PAGE, "page", { actions: true });
		expect(shown).not.toEqual(ocrImage(WRITTEN));
		expect(runPage).toHaveBeenNthCalledWith(1, shown, transcriptionPrompt("page", { actions: true }, FORM_PAGE), true);
		expect(runPage).toHaveBeenNthCalledWith(2, ocrImage(WRITTEN), TRANSCRIPTION_PROMPT, false);
		expect(runPage).toHaveBeenNthCalledWith(3, ocrImage(WRITTEN, "note"), NOTE_TRANSCRIPTION_PROMPT, false);
	});

	it("puts back the printed box the model left out, when the run asks for Actions alone", async () => {
		const { backend } = backendOver([textOutcome("Rechnung"), textOutcome("Rechnung")]);
		expect((await backend.recognize([FORM_PAGE], undefined, "page", { actions: true })).text).toBe("- [ ] Rechnung");
		expect((await backend.recognize([FORM_PAGE])).text).toBe("Rechnung");
	});

	it("reads a form field by field for Actions, each answer under its printed heading, as one page", async () => {
		const { backend, runPage } = backendOver([textOutcome("- [ ] Rechnung"), textOutcome("Later\n- [ ] Holz")]);
		const onPage = vi.fn();
		const result = await backend.recognize([FIELDS_PAGE], onPage, "page", { actions: true });
		expect(result.pages).toEqual([{ status: "ok", text: "## Urgent\n- [ ] Rechnung\n\n## Later\n- [ ] Holz" }]);
		expect(runPage).toHaveBeenCalledTimes(2);
		expect(onPage).toHaveBeenCalledTimes(1);
	});

	// Handwriting with a second loop in its a: the 8B read "agenda" as "@gnula" and "action" as "@action".
	it("reads a page again without @ when a line holds one before a small letter, and takes only the words it now reads with an a", async () => {
		const { backend, runPage } = backendOver([
			textOutcome("• @Anna Angebot\n• send the @gnula to Nora\n• test new @action feature"),
			textOutcome("• C Anna Angebot\n• send the agenda to Nora\n• test new action feature"),
		]);
		const result = await backend.recognize([page()], undefined, "page", { actions: true });
		expect(result.text).toBe("• @Anna Angebot\n• send the agenda to Nora\n• test new action feature");
		expect(runPage).toHaveBeenCalledTimes(2);
		expect(runPage).toHaveBeenNthCalledWith(1, ocrImage(page()), ACTIONS_TRANSCRIPTION_PROMPT, true);
		expect(runPage).toHaveBeenNthCalledWith(2, ocrImage(page()), ACTIONS_TRANSCRIPTION_PROMPT, true, true);
	});

	it("keeps an @ the second reading gives no a for, or cannot be laid beside", async () => {
		const read = async (first: string, second: string) => (await backendOver([textOutcome(first), textOutcome(second)]).backend.recognize([page()])).text;
		expect(await read("call Ben @home", "call Ben home")).toBe("call Ben @home");
		expect(await read("ask for @design\ntest @action", "ask for a design\ntest action")).toBe("ask for @design\ntest action");
		expect(await read("test @action\nend", "test action")).toBe("test @action\nend");
	});

	// A real page: "accounting" beside a printed box came back as "@accounting", without the box and as a delegated task.
	it("corrects an @ at the start of a line too, with the box or sign the second reading sees before it", async () => {
		const read = async (first: string, second: string) => (await backendOver([textOutcome(first), textOutcome(second)]).backend.recognize([page()])).text;
		expect(await read("- [ ] watch TV\n@accounting till Friday", "- [ ] watch TV\n- [ ] accounting till Friday")).toBe("- [ ] watch TV\n- [ ] accounting till Friday");
		expect(await read("- [ ] @accounting till Friday", "accounting till Friday")).toBe("- [ ] accounting till Friday");
		expect(await read("@action needed", "action needed")).toBe("action needed");
		expect(await read("@ben: Angebot\n@action", "• ben: Angebot\n• action")).toBe("@ben: Angebot\n• action");
	});

	it("reads a page once when its @ stands before a capital letter, alone or inside a word", async () => {
		const { backend, runPage } = backendOver([textOutcome("@Anna: Angebot\nask @Ben\n@ lena\nmail an@example.org")]);
		expect((await backend.recognize([page()])).text).toBe("@Anna: Angebot\nask @Ben\n@ lena\nmail an@example.org");
		expect(runPage).toHaveBeenCalledTimes(1);
	});

	it("keeps the first reading when the second fails", async () => {
		const { backend } = backendOver([textOutcome("test @action"), { kind: "page-failed", message: "exit 1" }]);
		const result = await backend.recognize([page()]);
		expect(result).toMatchObject({ status: "ok", text: "test @action" });
		expect(result.warnings).toBeUndefined();
	});

	it("reads a page once with a model whose @ was not measured", async () => {
		const runPage = vi.fn(async () => textOutcome("test @action"));
		const backend = new LocalOcrBackend({ runPage, settings: {}, generation: { ...MODEL_GENERATIONS[0], atTokens: [] } });
		expect((await backend.recognize([page()])).text).toBe("test @action");
		expect(runPage).toHaveBeenCalledTimes(1);
	});

	it("names the model generation it runs for the diagnostics", () => {
		expect(backendOver([]).backend.model).toBe(MODEL_GENERATIONS[0].label);
	});

	it("skips an empty page set without spawning anything", async () => {
		const { backend, runPage } = backendOver([]);

		expect(await backend.recognize([])).toEqual({ status: "skipped", pages: [], text: "", confidence: null });
		expect(runPage).not.toHaveBeenCalled();
	});

	it("joins each page's transcript with a blank line", async () => {
		const { backend } = backendOver([textOutcome("# One"), textOutcome("- two")]);

		const result = await backend.recognize([page(), page()]);
		expect(result.status).toBe("ok");
		expect(result.text).toBe("# One\n\n- two");
	});

	/**
	 * One spawn per page, strictly sequential, nothing kept alive (§8.3). Two concurrent processes are
	 * 27 GB -- the same arithmetic that produced the lock.
	 */
	it("runs one page at a time", async () => {
		let inFlight = 0;
		let peak = 0;
		const runPage = vi.fn(async () => {
			peak = Math.max(peak, ++inFlight);
			await Promise.resolve();
			inFlight--;
			return textOutcome("x");
		});
		const backend = new LocalOcrBackend({ runPage, settings: {}, generation: MODEL_GENERATIONS[0] });

		await backend.recognize([page(), page(), page()]);
		expect(runPage).toHaveBeenCalledTimes(3);
		expect(peak).toBe(1);
	});

	// Confidence is permanently null: the model reports none, and inventing one would put a fabricated
	// score in frontmatter.
	it("never reports a confidence", async () => {
		const { backend } = backendOver([textOutcome("a")]);

		expect((await backend.recognize([page()])).confidence).toBeNull();
	});
});

describe("failure mapping (§8.2)", () => {
	/**
	 * Case 1: the runtime will not start at all -> `unavailable`, and **the adapter remembers it for
	 * the rest of the run**. Otherwise it is 39 more pages of fans for 39 identical failures.
	 */
	it("returns unavailable and stops spawning once the runtime is broken", async () => {
		const { backend, runPage } = backendOver([{ kind: "runtime-broken", message: "spawn ENOENT" }]);

		const first = await backend.recognize([page(), page(), page()]);
		expect(first.status).toBe("unavailable");
		expect(runPage).toHaveBeenCalledTimes(1);

		const second = await backend.recognize([page(), page()]);
		expect(second.status).toBe("unavailable");
		expect(runPage).toHaveBeenCalledTimes(1);
	});

	// A repaired engine keeps its fingerprint, so this is what lets a sync read a digest's lost margin
	// notes again on the hour -- the remembered answer included, or every PDF after the first in the
	// run would wait for a different model instead.
	it("says nothing answered when the runtime is broken, and when it is remembered", async () => {
		const { backend } = backendOver([{ kind: "runtime-broken", message: "spawn ENOENT" }]);

		expect((await backend.recognize([page()])).retryable).toBe(true);
		expect((await backend.recognize([page()])).retryable).toBe(true);
	});

	// A broken runtime must never write a partial transcript: the sync skips an unchanged document
	// forever after, so half a note is permanent.
	it("keeps no text from a unit whose runtime died midway", async () => {
		const { backend } = backendOver([textOutcome("first page"), { kind: "runtime-broken", message: "killed" }]);

		const result = await backend.recognize([page(), page()]);
		expect(result.status).toBe("unavailable");
		expect(result.text).toBe("");
	});

	/**
	 * Case 2: one page fails while the runtime is healthy -> the other pages are kept and the unit is
	 * `ok`, following the Vision precedent -- **but with a line pushed into `skipErrors`**, which
	 * Vision does not do. Under §8.1, silently lost is permanently lost.
	 */
	it("keeps the good pages and reports the bad one", async () => {
		const { backend } = backendOver([textOutcome("kept"), { kind: "page-failed", message: "exit 1" }]);

		const result = await backend.recognize([page(), page()]);
		expect(result.status).toBe("ok");
		expect(result.text).toBe("kept");
		expect(result.warnings).toEqual(["a page could not be transcribed: exit 1"]);
		expect(result.warnings?.[0]).toContain("exit 1");
	});

	// The pages handed over are the changed ones the store did not have, so a position among them
	// is no page of the note: "page 2" of 40 changed pages 17 and 30 named page 2.
	it("does not number the page it lost", async () => {
		const { backend } = backendOver([textOutcome("kept"), { kind: "page-failed", message: "exit 1" }]);

		const result = await backend.recognize([page(), page()]);
		expect(result.warnings?.[0]).not.toMatch(/page \d/);
	});

	// The progress tick. This is the slowest backend, so it is the one whose bar would otherwise sit
	// still for minutes -- and a page that failed is as finished as one that read.
	it("reports every finished page, including one that failed", async () => {
		const { backend } = backendOver([textOutcome("a"), { kind: "page-failed", message: "exit 1" }, textOutcome("c")]);
		const onPage = vi.fn();

		await backend.recognize([page(), page(), page()], onPage);
		expect(onPage).toHaveBeenCalledTimes(3);
	});

	// The unit is abandoned, so the caller counts its remaining pages at the end rather than hearing
	// about pages this backend never looked at.
	it("stops reporting pages once the runtime dies", async () => {
		const { backend } = backendOver([textOutcome("a"), { kind: "runtime-broken", message: "killed" }]);
		const onPage = vi.fn();

		await backend.recognize([page(), page(), page()], onPage);
		expect(onPage).toHaveBeenCalledTimes(1);
	});

	/** Case 3: no page produced text and at least one errored -> `failed`. */
	it("fails a unit where every page errored", async () => {
		const { backend } = backendOver([{ kind: "page-failed", message: "exit 1" }]);

		const result = await backend.recognize([page()]);
		expect(result.status).toBe("failed");
		expect(result.warnings).toHaveLength(1);
	});

	// A genuinely blank page is not a failure; Vision reads it the same way.
	it("skips a unit whose pages were simply blank", async () => {
		const { backend } = backendOver([textOutcome(""), textOutcome("   ")]);

		expect((await backend.recognize([page(), page()])).status).toBe("skipped");
	});

	it("probes again on the next sync, because the adapter is built per run", async () => {
		const broken = backendOver([{ kind: "runtime-broken", message: "gone" }]);
		await broken.backend.recognize([page()]);

		const fresh = backendOver([textOutcome("back")]);
		expect((await fresh.backend.recognize([page()])).status).toBe("ok");
	});
});

describe("typed text", () => {
	/**
	 * The rasterizer draws ink, so text the user typed on the page is not in the image at all. Vision
	 * splices it in at each line's box; this backend reads one image per invocation and is given no
	 * boxes, so it appends per page -- exactly as the Pro providers do. Dropping it would silently
	 * lose the user's own words.
	 */
	it("appends the page's typed text to that page's transcript", async () => {
		const { backend } = backendOver([textOutcome("handwritten")]);

		const result = await backend.recognize([page("typed on the device")]);
		expect(result.text).toContain("handwritten");
		expect(result.text).toContain("typed on the device");
	});

	// Typed text is exact digital text; a page with nothing but typing still has content.
	it("keeps a page that holds only typed text", async () => {
		const { backend } = backendOver([textOutcome("")]);

		const result = await backend.recognize([page("only typing")]);
		expect(result.status).toBe("ok");
		expect(result.text).toBe("only typing");
	});
});

describe("timing", () => {
	it("records each page's duration into the live settings blob", async () => {
		const blob: Record<string, unknown> = {};
		const { backend } = backendOver([textOutcome("a", 12_000), textOutcome("b", 16_000)], blob);

		await backend.recognize([page(), page()]);
		expect(readLocalModelSettings(blob).recentPageMs).toEqual([12_000, 16_000]);
	});

	// A card may never have been drawn for this model, so the first page it reads has to start the window.
	it("starts a new window on a model the window was not measured on", async () => {
		const blob: Record<string, unknown> = { recentPageMs: [1_000, 1_000], recentPageModel: "another-model" };
		const { backend } = backendOver([textOutcome("a", 12_000)], blob);

		await backend.recognize([page()]);

		expect(readLocalModelSettings(blob).recentPageMs).toEqual([12_000]);
	});

	it("times only the pages that produced something", async () => {
		const blob: Record<string, unknown> = {};
		const { backend } = backendOver([{ kind: "page-failed", message: "no" }, textOutcome("b", 16_000)], blob);

		await backend.recognize([page(), page()]);
		expect(readLocalModelSettings(blob).recentPageMs).toEqual([16_000]);
	});

	// The window estimates what a page costs; a margin note takes a fraction of that, and thirty of
	// them made a long re-transcribe look like a few minutes.
	it("leaves margin notes out of the page timings", async () => {
		const blob: Record<string, unknown> = {};
		const { backend } = backendOver([textOutcome("note", 2_000)], blob);

		await backend.recognize([page()], undefined, "note");
		expect(readLocalModelSettings(blob).recentPageMs ?? []).toEqual([]);
	});

	it("keeps the window bounded across many pages", async () => {
		const blob: Record<string, unknown> = {};
		const outcomes = Array.from({ length: ENOUGH_PAGES_TO_MEASURE + 4 }, () => textOutcome("x"));
		const { backend } = backendOver(outcomes, blob);

		await backend.recognize(outcomes.map(() => page()));
		expect(readLocalModelSettings(blob).recentPageMs).toHaveLength(ENOUGH_PAGES_TO_MEASURE);
	});
});

describe("classifyRun", () => {
	function run(overrides: Partial<FinishedRun> = {}): FinishedRun {
		return { code: 0, timedOut: false, stdout: "a transcript", stderr: "", executablePresent: true, ...overrides };
	}

	it("reads a clean exit as the page's text", () => {
		expect(classifyRun(run())).toEqual({ kind: "text", text: "a transcript", durationMs: 0 });
	});

	/**
	 * The defect the release gate found, and the reason this function exists.
	 *
	 * A page that hit the ten-minute timer was read as case 1, which throws the whole document away,
	 * remembers the runtime as broken and returns `unavailable` for every further unit of the sync. The
	 * run that found it had already transcribed six pages, so the runtime was demonstrably healthy --
	 * and the same page took 7.3 s on the next attempt.
	 */
	it("reads a timeout as one slow page, never as a broken runtime", () => {
		const outcome = classifyRun(run({ code: null, timedOut: true, stdout: "" }));

		expect(outcome.kind).toBe("page-failed");
	});

	// §8.2 case 1: a missing MSVC redistributable fails exactly this silently.
	it("reads an immediate exit with nothing on stdout as a runtime that cannot run here", () => {
		const outcome = classifyRun(run({ code: 1, stdout: "", stderr: "The code execution cannot proceed" }));

		expect(outcome.kind).toBe("runtime-broken");
		expect(outcome.kind === "runtime-broken" && outcome.message).toContain("The code execution cannot proceed");
	});

	it("keeps a non-zero exit that still wrote something to case 2", () => {
		expect(classifyRun(run({ code: 3 })).kind).toBe("page-failed");
	});

	// §5.7: antivirus takes the 12 MB engine and can do it between two pages of one sync.
	it("reads a vanished executable as the removed engine, whatever the exit looked like", () => {
		for (const extra of [{ code: 1, stdout: "" }, { code: null, timedOut: true, stdout: "" }, { code: 3 }]) {
			expect(classifyRun(run({ ...extra, executablePresent: false })).kind).toBe("runtime-broken");
		}
	});
});

/**
 * The argv is where the memory floor is actually honoured. Without `-c` llama.cpp sizes the KV cache
 * from the model's own declared context, and Qwen3-VL-8B declares one big enough to take the peak
 * from 7.99 GB to 42.82 GB -- on the machines this generation's 16 GB floor newly admits.
 */
describe("pageArgs", () => {
	const paths = { modelFile: "/m/model.gguf", mmprojFile: "/m/mmproj.gguf" } as never;
	const withContext = { ...MODEL_GENERATIONS[0], contextTokens: 8192 };
	const withoutContext = { ...MODEL_GENERATIONS[0], contextTokens: null };

	it("pins the context when the generation names one", () => {
		const args = pageArgs(paths, "/tmp/page.png", withContext, TRANSCRIPTION_PROMPT);

		expect(args.slice(-2)).toEqual(["-c", "8192"]);
		expect(args).toContain("/m/mmproj.gguf");
	});

	// Every install before 2026-09-09 ran without one, and its published figure was measured that way.
	it("passes no context at all when the generation names none", () => {
		expect(pageArgs(paths, "/tmp/page.png", withoutContext, TRANSCRIPTION_PROMPT)).not.toContain("-c");
	});

	it("sends one image per process, at temperature zero and a fixed seed", () => {
		const args = pageArgs(paths, "/tmp/page.png", withContext, TRANSCRIPTION_PROMPT);

		expect(args.filter((a) => a === "--image")).toHaveLength(1);
		expect(args[args.indexOf("--temp") + 1]).toBe("0");
		expect(args[args.indexOf("--seed") + 1]).toBe("42");
	});

	// The accuracy on the model card was measured without the penalty, so a read without Actions must not get it.
	it("asks for less repetition only when the page is read for its signs", () => {
		const signs = pageArgs(paths, "/tmp/page.png", withContext, ACTIONS_TRANSCRIPTION_PROMPT, true);
		expect(signs[signs.indexOf("--presence-penalty") + 1]).toBe("1.5");
		expect(pageArgs(paths, "/tmp/page.png", withContext, TRANSCRIPTION_PROMPT)).not.toContain("--presence-penalty");
	});

	it("rules out an @ only when asked to, with the generation's own tokens", () => {
		const without = pageArgs(paths, "/tmp/page.png", { ...withContext, atTokens: [31, 569] }, TRANSCRIPTION_PROMPT, false, true);
		expect(without.filter((_, i) => without[i - 1] === "--logit-bias")).toEqual(["31-100", "569-100"]);
		expect(pageArgs(paths, "/tmp/page.png", { ...withContext, atTokens: [31, 569] }, TRANSCRIPTION_PROMPT)).not.toContain("--logit-bias");
	});

	// #218: Qwen2.5-VL's vision encoder on Metal (M5 Max, macOS 27) reads every page as "@@@@".
	it("keeps the vision encoder on the CPU when the generation says so, and on the GPU otherwise", () => {
		expect(pageArgs(paths, "/tmp/page.png", { ...withContext, encoderOnCpu: true }, TRANSCRIPTION_PROMPT)).toContain("--no-mmproj-offload");
		expect(pageArgs(paths, "/tmp/page.png", { ...withContext, encoderOnCpu: false }, TRANSCRIPTION_PROMPT)).not.toContain("--no-mmproj-offload");
	});
});

/**
 * The guard that decides whether a sync -- or a Resume -- has to stand aside, and the one place a
 * download and a transcription are told apart. Real files in a real temporary directory: what is
 * under test is precisely which files the guard looks at, and a faked `fs` would answer whatever the
 * test already believed.
 */
describe("isLocalModelBusy", () => {
	let root: string;
	let paths: LocalModelPaths;

	beforeEach(() => {
		Platform.isDesktop = true;
		root = fs.mkdtempSync(path.join(os.tmpdir(), "tagged-sync-busy-"));
		paths = {
			root,
			runtimeDir: path.join(root, "runtime"),
			runtimeExecutable: path.join(root, "runtime", "llama-mtmd-cli"),
			modelDir: path.join(root, "model"),
			modelFile: path.join(root, "model", "model.gguf"),
			mmprojFile: path.join(root, "model", "mmproj.gguf"),
			verifiedMarker: path.join(root, "verified"),
			corruptMarker: path.join(root, "corrupt"),
			lockFile: path.join(root, "lock"),
			modelPart: path.join(root, "model", "model.gguf.part"),
			mmprojPart: path.join(root, "model", "mmproj.gguf.part"),
		};
	});

	afterEach(() => {
		fs.rmSync(root, { recursive: true, force: true });
		Platform.isDesktop = false;
	});

	it("says no while nothing holds the lock", () => {
		expect(isLocalModelBusy(paths)).toBe(false);
	});

	// A held lock with no `.part` anywhere is a transcription, and a fresh engine directory that does
	// not exist yet is not evidence of anything.
	it("says yes for a held lock with nothing being written beside it", () => {
		writeLock(paths, Date.now());

		expect(isLocalModelBusy(paths)).toBe(true);
	});

	// Either half of a download holds the same lock for hours. Reading that as a transcription is what
	// made Resume refuse with "another vault is transcribing" against the vault's own download.
	it("reads a lock held beside a half-written model as the download it is", () => {
		writeLock(paths, Date.now());
		fs.writeFileSync(paths.modelPart, "half a model");

		expect(isLocalModelBusy(paths)).toBe(false);
	});

	it("reads a half-written mmproj the same way", () => {
		writeLock(paths, Date.now());
		fs.writeFileSync(paths.mmprojPart, "half an mmproj");

		expect(isLocalModelBusy(paths)).toBe(false);
	});

	/**
	 * The engine half, and the reason the directory is *read* rather than one filename rebuilt: the
	 * archive's name comes from the artefact table and changes with the platform and with every
	 * llama.cpp revision, so a rebuilt name is one release behind by construction.
	 */
	it("finds a part in the engine directory whatever it is called", () => {
		writeLock(paths, Date.now());
		fs.mkdirSync(paths.runtimeDir, { recursive: true });
		fs.writeFileSync(path.join(paths.runtimeDir, "some-future-archive.tar.gz.part"), "half an engine");

		expect(isLocalModelBusy(paths)).toBe(false);
	});
});
