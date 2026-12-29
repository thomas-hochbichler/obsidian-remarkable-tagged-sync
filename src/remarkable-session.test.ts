import type { Entries, ItemRef, RawEntry } from "rmapi-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openSession } from "./remarkable-session";

/**
 * A notebook's `.content` as the cloud sent it in issue #156: only these six keys, none of the
 * fields rmapi-js's document schema requires (`documentMetadata`, `extraMetadata`, `fontName`,
 * `lineHeight`, `textAlignment`, `textScale`). The key list is exact -- it is what the reporter's
 * ZodError named as "unrecognized" for the collection branch of the content union.
 */
const MINIMAL_CONTENT = JSON.stringify({
	coverPageNumber: -1,
	cPages: { lastOpened: { timestamp: "1:1", value: "" }, original: { timestamp: "1:1", value: -1 }, pages: [], uuids: null },
	fileType: "notebook",
	formatVersion: 2,
	orientation: "portrait",
	pageCount: 0,
	tags: [{ name: "work", timestamp: 1 }],
});

const METADATA = JSON.stringify({
	visibleName: "Slim notebook",
	lastModified: "1757700000000",
	parent: "",
	pinned: false,
	type: "DocumentType",
});

const entry = (id: string, hash: string): RawEntry => ({ hash, type: 0, id, subfiles: 0, size: 1 });

/** rmapi-js 14 reads the device id out of the session token, so it has to be shaped like a JWT. */
const SESSION_TOKEN = `header.${Buffer.from(JSON.stringify({ "device-id": "device-1" })).toString("base64url")}.signature`;

describe("openSession", () => {
	it("lists a notebook whose .content has only the six keys from issue #156", async () => {
		const api = openSession(SESSION_TOKEN);
		const raw = api.raw;
		raw.getRootHash = vi.fn().mockResolvedValue(["root-hash", 1, 4]);
		raw.getEntries = vi.fn(async ({ id }: ItemRef): Promise<Entries> =>
			id === "root"
				? { id: "root", size: 1, entries: [entry("doc-1", "doc-hash")] }
				: { id: "doc-1", size: 2, entries: [entry("doc-1.metadata", "meta-hash"), entry("doc-1.content", "content-hash")] },
		);
		raw.getText = vi.fn(async ({ id }: ItemRef) => (id.endsWith(".content") ? MINIMAL_CONTENT : METADATA));

		const items = await api.listItems();

		expect(items).toEqual([expect.objectContaining({ id: "doc-1", type: "DocumentType", fileType: "notebook", tags: [{ name: "work", timestamp: 1 }] })]);
	});
});

// Issue #328: "Error: line '' was not formatted correctly", on the first tag scan. The real rmapi-js
// parses the lists here; only the network is a fake.
describe("a file list with an empty line in it", () => {
	const hashOf = (digit: string) => digit.repeat(64);
	const ROOT = hashOf("0");
	const DOC = hashOf("1");
	const META_LINE = `${hashOf("2")}:0:doc-1.metadata:0:1\n`;
	const CONTENT_LINE = `${hashOf("3")}:0:doc-1.content:0:1\n`;
	const DOC_LINE = `${DOC}:80000000:doc-1:2:2\n`;

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	/** Lists an account whose root list and one document's list are exactly these texts. */
	async function listAccount(rootList: string, docList = `3\n${META_LINE}${CONTENT_LINE}`) {
		const files: Record<string, string> = { [ROOT]: rootList, [DOC]: docList, [hashOf("2")]: METADATA, [hashOf("3")]: MINIMAL_CONTENT };
		vi.stubGlobal("fetch", async (url: string) =>
			new Response(url.endsWith("/sync/v4/root") ? JSON.stringify({ hash: ROOT, generation: 1, schemaVersion: 3 }) : files[url.slice(-64)]),
		);
		return (await openSession(SESSION_TOKEN).listItems()).map((item) => item.id);
	}

	it("lists an account without documents", async () => {
		await expect(listAccount("3\n\n")).resolves.toEqual([]);
	});

	it("lists the documents when the account's own list ends in one", async () => {
		await expect(listAccount(`4\n0:.:1:2\n${DOC}:0:doc-1:2:2\n\n`)).resolves.toEqual(["doc-1"]);
	});

	it("lists the document when its list has one between two files", async () => {
		await expect(listAccount(`3\n${DOC_LINE}`, `3\n${META_LINE}\n${CONTENT_LINE}`)).resolves.toEqual(["doc-1"]);
	});

	it("still rejects a line that holds something other than an entry", async () => {
		await expect(listAccount(`3\n${DOC_LINE}garbage\n`)).rejects.toThrow("line 'garbage' was not formatted correctly");
	});
});
