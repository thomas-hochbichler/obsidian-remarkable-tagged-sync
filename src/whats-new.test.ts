import { describe, expect, it } from "vitest";
import type { Entitlement } from "./licence-state";
import { type ActionsHere, actionsHere, actionsStep, backgroundStep, dueTab, isNewerRelease, WHATS_NEW_RELEASE } from "./whats-new";

const PRO: Entitlement = { tier: "pro", since: "2026-12-01T00:00:00.000Z", stale: false };
const FREE: Entitlement = { tier: "free", reason: "never-bought" };

describe("which tab is due", () => {
	it("shows the news to a vault that has data and never saw any, as every 1.12 vault", () => {
		expect(dueTab({ at: "start", seen: null, hadData: true })).toBe("whats-new");
	});

	it("shows the news after an older release, whatever data.json held", () => {
		expect(dueTab({ at: "start", seen: "1.9", hadData: true })).toBe("whats-new");
		expect(dueTab({ at: "start", seen: "1.9", hadData: false })).toBe("whats-new");
	});

	it("shows nothing once this release was seen, nor after a downgrade", () => {
		expect(dueTab({ at: "start", seen: WHATS_NEW_RELEASE, hadData: true })).toBeNull();
		expect(dueTab({ at: "start", seen: "99.0", hadData: true })).toBeNull();
	});

	it("welcomes only a user who has just switched the plugin on in a vault without data", () => {
		expect(dueTab({ at: "enable", seen: null, hadData: false })).toBe("welcome");
		// A mere start: the data may still be on its way from another computer.
		expect(dueTab({ at: "start", seen: null, hadData: false })).toBeNull();
		expect(dueTab({ at: "enable", seen: WHATS_NEW_RELEASE, hadData: false })).toBeNull();
		expect(dueTab({ at: "enable", seen: null, hadData: true })).toBeNull();
	});
});

describe("which release is newer", () => {
	it("compares part by part as numbers", () => {
		expect(isNewerRelease("1.13", "1.9")).toBe(true);
		expect(isNewerRelease("1.9", "1.13")).toBe(false);
		expect(isNewerRelease("2.0", "1.13")).toBe(true);
		expect(isNewerRelease("1.13", "1.13")).toBe(false);
	});

	it("reads a missing part as 0, and a marker nobody can read as an old one", () => {
		expect(isNewerRelease("1.13", "1.13.0")).toBe(false);
		expect(isNewerRelease("1.13.1", "1.13")).toBe(true);
		expect(isNewerRelease("1.13", "nonsense")).toBe(true);
	});
});

describe("what the tab says about Actions here", () => {
	const here = (over: Partial<ActionsHere>): ActionsHere => ({ entitlement: PRO, on: false, backend: "local", keepsSigns: "measured", ...over });

	it("leads to the one thing left to do", () => {
		expect(actionsStep(here({}))).toBe("turn-on");
		expect(actionsStep(here({ on: true }))).toBe("open-settings");
		expect(actionsStep(here({ keepsSigns: "unmeasured" }))).toBe("turn-on");
		// On, but with a reader that drops the signs, it does nothing yet.
		expect(actionsStep(here({ on: true, keepsSigns: "none" }))).toBe("choose-model");
		// Pro first: another model alone would not get a free vault there.
		expect(actionsStep(here({ entitlement: FREE, keepsSigns: "none" }))).toBe("get-pro");
	});

	it("says whether the model was measured", () => {
		expect(actionsHere(here({}))).toEqual([expect.stringContaining("the model Actions was measured with")]);
		expect(actionsHere(here({ backend: "openai", keepsSigns: "unmeasured" }))).toEqual([expect.stringContaining("was not measured with it")]);
	});

	it("names what reads the pages now where the signs are lost, and what Actions needs", () => {
		const said = (backend: string): string => actionsHere(here({ backend, keepsSigns: "none" }))[0];
		expect(said("vision")).toContain("Apple Vision");
		expect(said("off")).toContain("not read in this vault");
		expect(said("local")).toContain("not downloaded yet");
		expect(said("some-later-backend")).toContain("The model that reads your pages does not keep the signs.");
		for (const backend of ["vision", "off", "local", "some-later-backend"]) {
			expect(said(backend)).toContain("Actions needs Qwen3-VL-8B (Apple silicon with 16 GB of memory, or Windows on ARM with 24 GB)");
		}
	});

	it("tells a vault without Pro that both features are part of it", () => {
		expect(actionsHere(here({ entitlement: FREE }))).toHaveLength(2);
		expect(actionsHere(here({ entitlement: FREE }))[1]).toBe("Actions and Notebook background are part of Tagged Sync Pro.");
	});
});

describe("what the tab offers for Notebook background", () => {
	it("leads to Pro, to the switch, or to the settings", () => {
		expect(backgroundStep(PRO, false)).toBe("turn-on");
		expect(backgroundStep(PRO, true)).toBe("open-settings");
		// The switch can still be on after a trial, and does nothing then.
		expect(backgroundStep(FREE, true)).toBe("get-pro");
	});
});
