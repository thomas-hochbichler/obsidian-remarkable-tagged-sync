import { afterEach, describe, expect, it, vi } from "vitest";
import type { RasterImage } from "./page-rasterizer";
import { drawText, measureText } from "./printed-text";

/** A canvas whose letters are solid blocks: ten pixels wide each, as high as the font, standing on `y`. */
function withCanvas() {
	const fonts: string[] = [];
	class Canvas {
		private readonly inked: [number, number, number, number][] = [];
		font = "";
		constructor(
			readonly width: number,
			readonly height: number,
		) {}
		getContext() {
			return this;
		}
		measureText(text: string) {
			fonts.push(this.font);
			return { width: text.length * 10 };
		}
		fillText(text: string, x: number, y: number) {
			this.inked.push([x, y - Number(/(\d+)px/.exec(this.font)?.[1]), x + text.length * 10, y]);
		}
		getImageData(_x: number, _y: number, width: number, height: number) {
			const data = new Uint8ClampedArray(width * height * 4);
			for (const [left, top, right, bottom] of this.inked) {
				for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) data[(y * width + x) * 4 + 3] = 255;
			}
			return { data };
		}
	}
	vi.stubGlobal("OffscreenCanvas", Canvas);
	return fonts;
}

const blank = (): RasterImage => ({ width: 60, height: 40, pixels: new Uint8Array(60 * 40).fill(200) });
/** The box of the black pixels: left, top, right, bottom. */
function black({ width, pixels }: RasterImage): number[] {
	const at = [...pixels.keys()].filter((i) => pixels[i] === 0);
	const [xs, ys] = [at.map((i) => i % width), at.map((i) => Math.floor(i / width))];
	return [Math.min(...xs), Math.min(...ys), Math.max(...xs) + 1, Math.max(...ys) + 1];
}

afterEach(() => vi.unstubAllGlobals());

describe("a template's printed words", () => {
	it("stand on their line at their place, and leave the picture around them as it is", () => {
		withCanvas();
		const image = blank();
		drawText(image, "ab", 5, 30, 10, false);
		expect(black(image)).toEqual([5, 20, 25, 30]);
		expect(image.pixels.filter((pixel) => pixel === 200)).toHaveLength(60 * 40 - 200);
	});

	it("are cut at the edges of the picture", () => {
		withCanvas();
		const image = blank();
		drawText(image, "ab", -5, 5, 10, false);
		drawText(image, "ab", 50, 45, 10, false);
		expect(black(image)).toEqual([0, 0, 60, 40]);
		// Never round the edge into the next row.
		expect([image.pixels[59], image.pixels[39 * 60]]).toEqual([200, 200]);
	});

	it("are measured in the font they are drawn in", () => {
		const fonts = withCanvas();
		expect([measureText("Tasks", 24, true), measureText("Tasks", 24, false)]).toEqual([50, 50]);
		expect(fonts).toEqual(["bold 24px sans-serif", "24px sans-serif"]);
	});

	it("are left out where there is no canvas, and measured by a guess", () => {
		vi.stubGlobal("OffscreenCanvas", undefined);
		const image = blank();
		drawText(image, "ab", 5, 30, 10, false);
		expect(image).toEqual(blank());
		expect(measureText("Tasks", 24, false)).toBe(60);
	});
});
