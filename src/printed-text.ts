// A template's printed words, drawn with the system's own font. The one part of the page image that needs
// a canvas: ink is discs and lines, letters are not. Every alphabet the computer can show comes with it.

import type { RasterImage } from "./page-rasterizer";

function canvasFor(width: number, height: number): OffscreenCanvasRenderingContext2D | null {
	return typeof OffscreenCanvas === "undefined" ? null : new OffscreenCanvas(width, height).getContext("2d");
}

const fontOf = (size: number, bold: boolean): string => `${bold ? "bold " : ""}${size}px sans-serif`;

/** How wide a text is drawn. Without a canvas, a guess: half the size for each letter. */
export function measureText(text: string, size: number, bold: boolean): number {
	const context = canvasFor(1, 1);
	if (context === null) return text.length * size * 0.5;
	context.font = fontOf(size, bold);
	return context.measureText(text).width;
}

/** Draws a text in black, its letters standing on `y`, from `x` on. Without a canvas, nothing. */
export function drawText(image: RasterImage, text: string, x: number, y: number, size: number, bold: boolean): void {
	// The canvas is the text's own box: room above for the tallest letters, below for the tails.
	const [left, top] = [Math.floor(x), Math.floor(y - size * 1.2)];
	const [width, height] = [Math.ceil(measureText(text, size, bold)) + 2, Math.ceil(size * 1.6) + 1];
	const context = canvasFor(width, height);
	if (context === null) return;
	context.font = fontOf(size, bold);
	context.fillText(text, x - left, y - top);
	const { data } = context.getImageData(0, 0, width, height);
	for (let row = Math.max(0, -top); row < height && top + row < image.height; row++) {
		for (let column = Math.max(0, -left); column < width && left + column < image.width; column++) {
			const at = (top + row) * image.width + left + column;
			image.pixels[at] = Math.min(image.pixels[at], 255 - data[(row * width + column) * 4 + 3]);
		}
	}
}
