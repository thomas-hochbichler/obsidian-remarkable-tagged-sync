// A done task as the bullet journal draws it: a dot, a cross over the dot, then the words.
import type { RmPage, RmStroke } from "../../src/rm-parser";

/** A stroke through the given points, in device pixels. */
export function stroke(...points: [number, number][]): RmStroke {
	return {
		layerId: "layer-1",
		id: `stroke-${points.join("-")}`,
		timestamp: "0001",
		penType: 0,
		color: 0,
		brushSize: 2,
		points: points.map(([x, y]) => ({ x, y, speed: 0, width: 2, direction: 0, pressure: 1 })),
	};
}

export function pageOf(...strokes: RmStroke[]): RmPage {
	return { formatVersion: 6, layers: [{ id: "layer-1", name: null, strokes }] };
}

/** A dot of ten pixels, scribbled round its middle. */
export const DOT = stroke([25, 25], [33, 27], [30, 34], [25, 31], [31, 26]);
/** The two lines of a cross whose middle is on {@link DOT}. */
export const FALLING = stroke([10, 10], [30, 31], [50, 50]);
export const RISING = stroke([8, 48], [30, 29], [52, 12]);
/** What stands for the words of the line. */
export const WORDS = stroke([90, 15], [100, 45], [110, 15], [120, 45]);
