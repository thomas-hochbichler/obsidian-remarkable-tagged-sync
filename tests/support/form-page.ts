// A page with a printed checkbox and one line written beside it.
import type { PageBackground, RmPage } from "../../src/rm-parser";
import { pageOf, stroke } from "./crossed-dot-page";

/** One printed box of 40 pixels, left of the writing, on the screen of a reMarkable 2. */
export const FORM: PageBackground = {
	widthPx: 1404,
	shapes: [{ kind: "path", lines: [[[-600, 580], [-560, 580], [-560, 620], [-600, 620], [-600, 580]].map(([x, y]) => ({ x, y }))], width: 3, stroke: 0, fill: null }],
};

/** The written line alone, as the scene file holds it. */
export const WRITTEN: RmPage = pageOf(stroke([-500, 600], [-300, 600]));

export const FORM_PAGE: RmPage = { ...WRITTEN, background: FORM };
