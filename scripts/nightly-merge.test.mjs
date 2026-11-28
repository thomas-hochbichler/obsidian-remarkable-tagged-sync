import { describe, expect, it } from "vitest";
import { commitSubject, mergeParts } from "./nightly-merge.mjs";

const NOW = "2026-08-24T03:10:00.000Z";
const RUN = { commit: "abc", runId: "1", runUrl: "https://example/runs/1" };

describe("merging the part files into the verdict", () => {
	it("a job that did not report becomes unknown -- never last night's value wearing a fresh timestamp", () => {
		const verdict = mergeParts({ parts: {}, previous: null, now: NOW, run: RUN });
		expect(verdict.parts.ocr.status).toBe("unknown");
		expect(verdict.parts.ocr.detail.reason).toBe("job did not report");
		expect(verdict.parts.ocr.measuredAt).toBe(NOW);
	});

	it("a measured part stamps lastMeasuredAt with its own measuredAt", () => {
		const verdict = mergeParts({
			parts: { ocr: { status: "pass", measuredAt: NOW, detail: {} } },
			previous: null,
			now: NOW,
			run: RUN,
		});
		expect(verdict.parts.ocr.lastMeasuredAt).toBe(NOW);
	});

	it("an unknown part carries the previous lastMeasuredAt forward, so the gate's second clock keeps ticking", () => {
		const previous = {
			parts: { ocr: { status: "pass", measuredAt: "2026-08-23T03:10:00.000Z", lastMeasuredAt: "2026-08-23T03:10:00.000Z", detail: {} } },
		};
		const verdict = mergeParts({
			parts: { ocr: { status: "unknown", measuredAt: NOW, detail: {} } },
			previous,
			now: NOW,
			run: RUN,
		});
		expect(verdict.parts.ocr.lastMeasuredAt).toBe("2026-08-23T03:10:00.000Z");
		expect(verdict.parts.ocr.measuredAt).toBe(NOW);
	});

	it("a part that has never measured carries no lastMeasuredAt at all", () => {
		const verdict = mergeParts({ parts: {}, previous: null, now: NOW, run: RUN });
		expect("lastMeasuredAt" in verdict.parts.perf).toBe(false);
	});
});

describe("the commit subject", () => {
	it("carries the headline number, so git log --oneline is the drift curve at a glance", () => {
		const verdict = mergeParts({
			parts: {
				ocr: {
					status: "pass",
					measuredAt: NOW,
					detail: { backends: { "openai/gpt-4o": { status: "pass", pages: {}, medianCer: 0.039 } } },
				},
			},
			previous: null,
			now: NOW,
			run: RUN,
		});
		expect(commitSubject(verdict)).toBe("chore(nightly): ocr pass (median CER 3.9 %) · perf unknown · vision unknown");
	});

	// The release is tagged on the verdict commit, and GitHub starts no workflow for a tag pushed on
	// a commit whose message carries a skip marker -- so the subject must not carry one.
	it("carries no skip marker, so the release can be tagged on the verdict commit", () => {
		const verdict = mergeParts({ parts: {}, previous: null, now: NOW, run: RUN });
		expect(commitSubject(verdict)).not.toMatch(/\[(skip ci|ci skip|no ci|skip actions|actions skip)\]/);
	});

	it("carries the perf number too, so the render cost has its own drift curve in the log", () => {
		const verdict = mergeParts({
			parts: {
				perf: { status: "pass", measuredAt: NOW, detail: { metrics: { renderPagesToPdfMs: 209.8, rasterizePageMs: 94 } } },
			},
			previous: null,
			now: NOW,
			run: RUN,
		});
		expect(commitSubject(verdict)).toBe("chore(nightly): ocr unknown · perf pass (render 210 ms) · vision unknown");
	});

	// Vision reads a median CER like the cloud backends do, and it goes in the subject for the same
	// reason: the OS moves the model underneath us on its own schedule, so the drift belongs where
	// `git log --oneline` shows it without opening a file.
	it("carries the Vision median too, since the OS can move it with nothing changed here", () => {
		const verdict = mergeParts({
			parts: {
				vision: { status: "pass", measuredAt: NOW, detail: { backends: { "vision/apple": { status: "pass", pages: {}, medianCer: 0.174 } } } },
			},
			previous: null,
			now: NOW,
			run: RUN,
		});
		expect(commitSubject(verdict)).toBe("chore(nightly): ocr unknown · perf unknown · vision pass (median CER 17.4 %)");
	});

	// What every non-Vision backend's text layer gets: the share of a perfect transcript that finds a
	// place on tonight's Vision boxes (searchable-pdf spec §7.4). The OS moves it as it moves the CER.
	it("carries the share of ground-truth words placed on Vision's boxes beside the Vision median", () => {
		const textLayer = { groundTruth: { words: 784, placed: 684, found: 684, onBox: 679 }, vision: { words: 742, ownBoxes: 742, placed: 742, found: 742, onBox: 737 } };
		const verdict = mergeParts({
			parts: {
				vision: { status: "pass", measuredAt: NOW, detail: { backends: { "vision/apple": { status: "pass", pages: {}, medianCer: 0.157 } }, textLayer } },
			},
			previous: null,
			now: NOW,
			run: RUN,
		});
		expect(commitSubject(verdict)).toBe("chore(nightly): ocr unknown · perf unknown · vision pass (median CER 15.7 %, layer 87.2 % placed)");
	});
});
