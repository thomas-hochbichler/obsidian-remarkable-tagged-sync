// What a notebook page has printed on it.
//
// A page names its template in the notebook's `.content`. One installed from Methods, or made by the
// user, is an item of the account itself, named `<uuid>:p`; its drawing is the file `<uuid>.template`.
// The tablet's own templates are in its firmware and never in the account: a page gives no more than the
// name, and the plugin has drawings of its own for the common ones (`builtin-templates.ts`).

import type { RawRemarkableApi } from "rmapi-js";
import { BUILTIN_TEMPLATES } from "./builtin-templates";
import { isOfflineError } from "./explain-error";
import type { Entitlement } from "./licence-state";
import { templateShapes } from "./page-template";
import { type DeviceCanvas, notebookPageFrame } from "./pdf-renderer";
import { measureText } from "./printed-text";
import type { RmPage } from "./rm-parser";

/** The gate of *Notebook background*, the template drawn in the PDF. The one place that reads the tier for it. */
export function notebookBackgroundAllowed(entitlement: Entitlement): boolean {
	return entitlement.tier !== "free";
}

/** Whether a run draws the background: the switch is on and the gate lets it through. */
export function notebookBackgroundOn(switchOn: boolean, entitlement: Entitlement): boolean {
	return switchOn && notebookBackgroundAllowed(entitlement);
}

type BackgroundApi = { raw: Pick<RawRemarkableApi, "getEntries" | "getHash"> };

/**
 * Puts the background on a page whose template the account holds or the plugin draws; every other page
 * comes back as it is.
 * `canvas` is the screen of the whole notebook (`notebookCanvas`): a page never drawn on does not say.
 */
export type BackgroundReader = (scene: RmPage, template: string | undefined, canvas: DeviceCanvas) => Promise<RmPage>;

/** `<uuid>:p`, the way a page names a template of the account. The letter is not known to be always `p`. */
const INSTALLED = /^([0-9a-f-]{36}):[a-z]$/i;

/**
 * Reads backgrounds for one run, each template once.
 *
 * A template that cannot be read leaves the page as it always was, ink alone, and says so in the console.
 * Unless nobody answered: the page would then count as read, and the next sync would not look again.
 *
 * `onUndrawn` hears the name of a template of the tablet's own that the plugin has no drawing of.
 */
export function backgroundReader(api: BackgroundApi, items: readonly { id: string; hash: string }[], onUndrawn?: (template: string) => void): BackgroundReader {
	const templates = new Map<string, Promise<unknown>>();

	const fetchTemplate = async (id: string): Promise<unknown> => {
		// By id and never by type: the listing calls a template a folder, as its `.content` is empty.
		const item = items.find((candidate) => candidate.id === id);
		if (item === undefined) throw new Error("the account does not hold it");
		const { entries } = await api.raw.getEntries({ id, hash: item.hash });
		const file = entries.find((entry) => entry.id === `${id}.template`);
		if (file === undefined) throw new Error("it has no drawing");
		return JSON.parse(new TextDecoder().decode(await api.raw.getHash(file)));
	};

	return async (scene, template = "", canvas) => {
		const builtin = BUILTIN_TEMPLATES.get(template);
		const id = INSTALLED.exec(template)?.[1];
		if (builtin === undefined && id === undefined) {
			if (template !== "" && template !== "Blank") onUndrawn?.(template);
			return scene;
		}
		try {
			if (id !== undefined && !templates.has(id)) templates.set(id, fetchTemplate(id));
			const drawing = builtin?.drawing ?? (await templates.get(id!));
			const { widthPx, heightPx } = canvas;
			// On a scrolled page the lines go on to the bottom of the page the PDF draws.
			const bottomPx = notebookPageFrame(scene, canvas).heightPx;
			return { ...scene, background: { widthPx, shapes: templateShapes(drawing, { widthPx, heightPx, bottomPx }, measureText), ...(builtin?.pattern === true ? { pattern: true } : {}) } };
		} catch (error) {
			if (isOfflineError(error)) throw error;
			console.warn(`Tagged Sync: could not read the template ${template}, so its page is read without it`, error);
			return scene;
		}
	};
}
