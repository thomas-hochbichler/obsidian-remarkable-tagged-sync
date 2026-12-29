import { actionsAllowed } from "./actions";
import type { Entitlement } from "./licence-state";
import type { OcrBackend as OcrBackendId } from "./note-builder";
import type { SignKeeping } from "./ocr-backend";
import { notebookBackgroundAllowed } from "./page-background";

/**
 * When the *What's new* tab and the welcome tab open, and what the first one says about this vault.
 * The tabs themselves are in `whats-new-view.ts`.
 */

/**
 * The feature release the bundled *What's new* text is about. Not the plugin version: a patch release
 * leaves it alone, so 1.14.1 opens nothing. It moves together with the text.
 */
export const WHATS_NEW_RELEASE = "1.14";

export type ReleaseTab = "whats-new" | "welcome";

/** What the plugin knows when it asks which tab is due. */
export interface ReleaseMoment {
	/** "start": the workspace is ready, after an update too. "enable": the user has just switched the plugin on. */
	at: "start" | "enable";
	/** The release this vault last showed on this computer, or `null` for none. */
	seen: string | null;
	/** Whether `data.json` held anything when the plugin loaded, before it saved a word itself. */
	hadData: boolean;
}

/**
 * The tab that is due, or `null`.
 *
 * No marker and no data is either a new install or a vault whose `data.json` has not arrived from
 * another computer yet. Only the user's own click on *Enable* tells them apart, so a mere start opens
 * nothing then -- and the caller saves no marker, or the news would be lost once the data arrives.
 */
export function dueTab({ at, seen, hadData }: ReleaseMoment): ReleaseTab | null {
	if (at === "enable") return seen === null && !hadData ? "welcome" : null;
	if (seen === null) return hadData ? "whats-new" : null;
	return isNewerRelease(WHATS_NEW_RELEASE, seen) ? "whats-new" : null;
}

/** "1.13" is newer than "1.9". What is not a number counts as 0, so a marker nobody can read is an old one. */
export function isNewerRelease(release: string, than: string): boolean {
	const parts = (version: string): number[] => version.split(".").map((part) => Number.parseInt(part, 10) || 0);
	const [a, b] = [parts(release), parts(than)];
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		const difference = (a[i] ?? 0) - (b[i] ?? 0);
		if (difference !== 0) return difference > 0;
	}
	return false;
}

/** Where the button of *Notebook background* leads. It needs no model, so there is one step less than for Actions. */
export type BackgroundStep = Exclude<ActionsStep, "choose-model">;

export function backgroundStep(entitlement: Entitlement, on: boolean): BackgroundStep {
	if (!notebookBackgroundAllowed(entitlement)) return "get-pro";
	return on ? "open-settings" : "turn-on";
}

/** What this vault reads with and may use, as far as Actions is concerned. */
export interface ActionsHere {
	entitlement: Entitlement;
	/** The Actions switch. */
	on: boolean;
	backend: OcrBackendId;
	keepsSigns: SignKeeping;
}

/** Where the button of Actions leads: the one thing left to do before it runs in this vault. */
export type ActionsStep = "get-pro" | "choose-model" | "turn-on" | "open-settings";

export function actionsStep({ entitlement, on, keepsSigns }: ActionsHere): ActionsStep {
	if (!actionsAllowed(entitlement)) return "get-pro";
	if (keepsSigns === "none") return "choose-model";
	return on ? "open-settings" : "turn-on";
}

const ACTIONS_NEEDS =
	"Actions needs Qwen3-VL-8B (Apple silicon with 16 GB of memory, or Windows on ARM with 24 GB), your own server or a cloud model.";

/** Why a backend that keeps no signs keeps none, where there is more to say than that. */
const KEEPS_NONE: Partial<Record<OcrBackendId, string>> = {
	vision: "Your pages are read by Apple Vision, which does not keep the signs.",
	off: "Handwriting is not read in this vault at the moment.",
	// Also the answer before the download, when there is no model to read with.
	local: "The local model set up here does not keep the signs, or is not downloaded yet.",
};

/** *Will it work here?*, a sentence per entry. */
export function actionsHere({ entitlement, backend, keepsSigns }: ActionsHere): string[] {
	const lines = {
		measured: ["Your pages are read by Qwen3-VL-8B, the model Actions was measured with. It can still misread a sign or a word, so each task links to its page."],
		unmeasured: ["Actions works with the model you chose, but it was not measured with it. Whether the signs are kept depends on that model. Each task links to its page, so check the first ones there."],
		none: [`${KEEPS_NONE[backend] ?? "The model that reads your pages does not keep the signs."} ${ACTIONS_NEEDS}`],
	}[keepsSigns];
	return actionsAllowed(entitlement) ? lines : [...lines, "Actions and Notebook background are part of Tagged Sync Pro."];
}
