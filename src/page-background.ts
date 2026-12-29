// What a notebook page has printed on it, fetched from the account the page came from.
//
// A page names its template in the notebook's `.content`. One installed from Methods, or made by the
// user, is an item of the account itself, named `<uuid>:p`; its drawing is the file `<uuid>.template`.
// The tablet's own templates are in its firmware and never in the account: a page names one, and there
// is nothing to fetch.

import type { RawRemarkableApi } from "rmapi-js";
import { isOfflineError } from "./explain-error";
import { templateShapes } from "./page-template";
import { declaredCanvas, RM_1_2 } from "./pdf-renderer";
import { measureText } from "./printed-text";
import type { RmPage } from "./rm-parser";

type BackgroundApi = { raw: Pick<RawRemarkableApi, "getEntries" | "getHash"> };

/** Puts the background on a page whose template the account holds; every other page comes back as it is. */
export type BackgroundReader = (scene: RmPage, template: string | undefined) => Promise<RmPage>;

/** `<uuid>:p`, the way a page names a template of the account. The letter is not known to be always `p`. */
const INSTALLED = /^([0-9a-f-]{36}):[a-z]$/i;

/**
 * Reads backgrounds for one run, each template once.
 *
 * A template that cannot be read leaves the page as it always was, ink alone, and says so in the console.
 * Unless nobody answered: the page would then count as read, and the next sync would not look again.
 */
export function backgroundReader(api: BackgroundApi, items: readonly { id: string; hash: string }[]): BackgroundReader {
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

	return async (scene, template) => {
		const id = INSTALLED.exec(template ?? "")?.[1];
		if (id === undefined || scene.layers.every((layer) => layer.strokes.length === 0)) return scene;
		try {
			if (!templates.has(id)) templates.set(id, fetchTemplate(id));
			const { widthPx, heightPx } = declaredCanvas([scene]) ?? RM_1_2;
			const bottomPx = scene.layers.flatMap((layer) => layer.strokes).reduce((bottom, stroke) => stroke.points.reduce((low, point) => Math.max(low, point.y), bottom), heightPx);
			return { ...scene, background: { widthPx, shapes: templateShapes(await templates.get(id), { widthPx, heightPx, bottomPx }, measureText) } };
		} catch (error) {
			if (isOfflineError(error)) throw error;
			console.warn(`Tagged Sync: could not read the template ${id}, so its page is read without it`, error);
			return scene;
		}
	};
}
