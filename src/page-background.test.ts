import { afterEach, describe, expect, it, vi } from "vitest";
import { pageOf, stroke } from "../tests/support/crossed-dot-page";
import { backgroundReader } from "./page-background";
import { PAPER_PRO, RM_1_2 } from "./pdf-renderer";
import type { RmPage } from "./rm-parser";

const ID = "0f0e0d0c-0b0a-4909-8807-060504030201";
const ITEMS = [{ id: ID, hash: "h-template" }];
const PAGE = pageOf(stroke([0, 100], [50, 100]));
const ROWS = { items: [{ type: "group", boundingBox: { x: 0, y: 0, width: "templateWidth", height: 936 }, repeat: { rows: "down" }, children: [{ type: "path", data: ["M", 0, 0, "L", "parentWidth", 0] }] }] };

function account(template: unknown = ROWS, files = [`${ID}.content`, `${ID}.template`]) {
	const raw = {
		getEntries: vi.fn(async () => ({ entries: files.map((id) => ({ id, hash: `h-${id}`, type: 0 as const, subfiles: 0, size: 0 })) })),
		getHash: vi.fn(async () => new TextEncoder().encode(typeof template === "string" ? template : JSON.stringify(template))),
	};
	const onUndrawn = vi.fn();
	const reader = backgroundReader({ raw } as unknown as Parameters<typeof backgroundReader>[0], ITEMS, onUndrawn);
	return { raw, onUndrawn, read: (scene: RmPage, template: string | undefined, canvas = RM_1_2) => reader(scene, template, canvas) };
}

afterEach(() => vi.restoreAllMocks());

describe("backgroundReader", () => {
	it("puts the drawing of an installed template on every page that names it, fetching it once", async () => {
		const { raw, read } = account();
		const [first, second] = await Promise.all([read(PAGE, `${ID}:p`), read(PAGE, `${ID}:p`)]);

		expect(first).toMatchObject({ layers: PAGE.layers, background: { widthPx: 1404 } });
		expect(first.background?.shapes).toHaveLength(2);
		expect(second.background).toEqual(first.background);
		expect(raw.getHash).toHaveBeenCalledTimes(1);
		expect(raw.getHash).toHaveBeenCalledWith(expect.objectContaining({ id: `${ID}.template` }));
		expect(PAGE.background).toBeUndefined();
	});

	it("lays the template out for the notebook's screen, and down to the end of a scrolled page", async () => {
		const { read } = account();
		const scrolled = await read(pageOf(stroke([0, 100], [0, 4000])), `${ID}:p`, PAPER_PRO);
		expect(scrolled.background?.widthPx).toBe(1620);
		expect(scrolled.background?.shapes).toHaveLength(5);
	});

	// A page never drawn on names no screen, so the notebook has to say which one it is.
	it("puts the drawing on a page without ink too, for the PDF", async () => {
		const { read } = account();
		const empty = await read(pageOf(), `${ID}:p`, PAPER_PRO);
		expect(empty.background?.widthPx).toBe(1620);
		expect(empty.background?.shapes).toHaveLength(3);
	});

	// The tablet's own templates are in its firmware, and about one page in twelve names none.
	it("leaves a page alone that names no template or one it has no drawing of, and says the name of that one", async () => {
		const { raw, read, onUndrawn } = account();
		for (const template of ["Blank", "Isometric", "constructor", undefined]) expect(await read(PAGE, template)).toBe(PAGE);
		expect(onUndrawn.mock.calls).toEqual([["Isometric"], ["constructor"]]);
		expect(raw.getEntries).not.toHaveBeenCalled();
	});

	it("reads the page as ink alone when its template is gone, empty, not JSON or beyond the plugin, and says so in the console", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const unreadable: [string, ReturnType<typeof account>, string][] = [
			["gone from the account", account(), "11111111-2222-4333-8444-555555555555:p"],
			["no drawing", account(ROWS, [`${ID}.content`]), `${ID}:p`],
			["not JSON", account("<svg/>"), `${ID}:p`],
			["an item the plugin does not know", account({ items: [{ type: "image" }] }), `${ID}:p`],
		];
		for (const [i, [what, { read }, template]] of unreadable.entries()) {
			expect(await read(PAGE, template), what).toBe(PAGE);
			expect(warn, what).toHaveBeenCalledTimes(i + 1);
		}
	});

	// Read as ink alone, the page would count as read, and no later sync would look for its boxes.
	it("fails when the account cannot be reached, so the page is read at the next sync", async () => {
		const { raw, read } = account();
		raw.getEntries.mockRejectedValue(new TypeError("Failed to fetch"));
		await expect(read(PAGE, `${ID}:p`)).rejects.toThrow("Failed to fetch");
	});
});
