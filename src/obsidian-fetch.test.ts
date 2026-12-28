import { beforeEach, describe, expect, it, vi } from "vitest";
import { isOfflineError } from "./explain-error";
import { expectCloudAnswers, MAX_REQUESTS_IN_FLIGHT, obsidianFetch, OUTAGE_RETRY_DELAYS_MS } from "./obsidian-fetch";

// Gap G30. This is the single point every cloud request in the plugin passes through -- reMarkable,
// Polar, and every LLM provider -- and it had no test file and 0 % coverage.
//
// It exists because reMarkable's API sends no CORS headers, so the renderer's own `fetch` is blocked
// before the request leaves. esbuild rewrites every free `fetch` in the bundle to this function at
// build time, which means a mistake here is not one broken feature: it is every request the plugin
// makes, in every vault, and it would look like the cloud being down.

const requested = vi.hoisted(() => ({
	calls: [] as { url: string; method: string; headers: Record<string, string>; body: unknown; throw: boolean }[],
	answer: {
		status: 200,
		headers: {} as Record<string, string>,
		arrayBuffer: new TextEncoder().encode("hello").buffer as ArrayBuffer,
	},
	/** When set, every request is rejected with it instead of answered. */
	failWith: null as Error | null,
	/** When set, every request waits here until the test lets it go -- for the in-flight tests. */
	held: null as (() => void)[] | null,
	/** Statuses the next requests answer with, one each, before `answer`'s own. */
	statuses: [] as number[],
}));

vi.mock("obsidian", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return {
		...actual,
		// The real stub throws on purpose, so a unit test that reached the network would be caught.
		// Replaced here because this file is *about* the call, and every answer is scripted.
		requestUrl: (options: { url: string; method: string; headers: Record<string, string>; body: unknown; throw: boolean }) => {
			requested.calls.push(options);
			if (requested.failWith) return Promise.reject(requested.failWith);
			if (requested.held) return new Promise((resolve) => requested.held?.push(() => resolve(requested.answer)));
			const status = requested.statuses.shift();
			return Promise.resolve(status === undefined ? requested.answer : { ...requested.answer, status });
		},
	};
});

beforeEach(() => {
	requested.calls.length = 0;
	requested.failWith = null;
	requested.held = null;
	requested.statuses = [];
	requested.answer = { status: 200, headers: {}, arrayBuffer: new TextEncoder().encode("hello").buffer as ArrayBuffer };
});

const lastCall = () => requested.calls.at(-1)!;

describe("what reaches requestUrl", () => {
	it("takes the URL out of a string, a URL, and a Request alike", async () => {
		// `input.toString()` looks right and is wrong for one of the three: a `Request` stringifies to
		// "[object Object]", which would fail as a malformed URL rather than as anything diagnosable.
		await obsidianFetch("https://example.test/a");
		expect(lastCall().url).toBe("https://example.test/a");

		await obsidianFetch(new URL("https://example.test/b?q=1"));
		expect(lastCall().url).toBe("https://example.test/b?q=1");

		await obsidianFetch(new Request("https://example.test/c"));
		expect(lastCall().url).toBe("https://example.test/c");
	});

	it("flattens headers from every shape the caller may hand them in", async () => {
		// rmapi-js passes a plain object today. A `Headers` or an entry array is a caller this shim
		// would silently send *unauthenticated* if it only read own properties -- and an unauthenticated
		// reMarkable request answers 401, which reads to the user as a broken connection.
		await obsidianFetch("https://example.test/", { headers: { Authorization: "Bearer t", "X-One": "1" } });
		expect(lastCall().headers).toEqual({ authorization: "Bearer t", "x-one": "1" });

		await obsidianFetch("https://example.test/", { headers: new Headers({ Authorization: "Bearer h" }) });
		expect(lastCall().headers).toEqual({ authorization: "Bearer h" });

		await obsidianFetch("https://example.test/", { headers: [["authorization", "Bearer a"]] });
		expect(lastCall().headers).toEqual({ authorization: "Bearer a" });
	});

	it("defaults to GET, and never lets requestUrl throw on an HTTP error", async () => {
		// `throw: false` is what makes this a `fetch`: a 404 is a Response with a status, not a
		// rejection. Without it every 404 in the plugin would surface as an exception, and the code
		// reading `response.status` would never run.
		await obsidianFetch("https://example.test/");

		expect(lastCall().method).toBe("GET");
		expect(lastCall().throw).toBe(false);
	});

	it("passes the method through when there is one", async () => {
		await obsidianFetch("https://example.test/", { method: "POST" });

		expect(lastCall().method).toBe("POST");
	});
});

describe("the body it forwards", () => {
	it("sends a string as it is, and nothing at all for no body", async () => {
		await obsidianFetch("https://example.test/", { method: "POST", body: '{"a":1}' });
		expect(lastCall().body).toBe('{"a":1}');

		await obsidianFetch("https://example.test/");
		expect(lastCall().body).toBeUndefined();
	});

	it("slices a Uint8Array to its own window, not to the whole buffer behind it", async () => {
		// The failure this prevents is silent and specific: a view onto a larger buffer -- which is
		// what a chunked read produces -- would otherwise send the *whole* buffer, so an upload would
		// carry bytes from whatever else shared it.
		const backing = new Uint8Array([0, 0, 1, 2, 3, 0, 0]);
		const view = backing.subarray(2, 5);

		await obsidianFetch("https://example.test/", { method: "PUT", body: view });

		expect(lastCall().body).toBeInstanceOf(ArrayBuffer);
		expect([...new Uint8Array(lastCall().body as ArrayBuffer)]).toEqual([1, 2, 3]);
	});

	it("forwards an ArrayBuffer untouched", async () => {
		const buffer = new Uint8Array([9, 8, 7]).buffer;

		await obsidianFetch("https://example.test/", { method: "PUT", body: buffer });

		expect(lastCall().body).toBe(buffer);
	});

	it("refuses a body shape it was not written for, rather than sending an empty one", async () => {
		// `requestUrl` takes `string | ArrayBuffer` only. A `FormData` or a `Blob` would arrive as
		// nothing, and the request would go out with an empty body and a success status -- the worst
		// possible outcome for an upload.
		await expect(obsidianFetch("https://example.test/", { method: "POST", body: new URLSearchParams({ a: "1" }) })).rejects.toThrow(
			TypeError,
		);
		await expect(obsidianFetch("https://example.test/", { method: "POST", body: new Blob(["x"]) })).rejects.toThrow(
			/cannot forward a Blob/,
		);
	});
});

describe("the Response it hands back", () => {
	it("carries the status, the headers and the bytes", async () => {
		requested.answer = {
			status: 201,
			headers: { "content-type": "application/json" },
			arrayBuffer: new TextEncoder().encode('{"ok":true}').buffer as ArrayBuffer,
		};

		const response = await obsidianFetch("https://example.test/");

		expect(response.status).toBe(201);
		expect(response.headers.get("content-type")).toBe("application/json");
		expect(await response.json()).toEqual({ ok: true });
	});

	it("gives an HTTP error back as a Response, because that is what fetch does", async () => {
		requested.answer = { status: 404, headers: {}, arrayBuffer: new TextEncoder().encode("nope").buffer as ArrayBuffer };

		const response = await obsidianFetch("https://example.test/");

		expect(response.ok).toBe(false);
		expect(response.status).toBe(404);
		expect(await response.text()).toBe("nope");
	});

	// The `Response` constructor **throws** on a body for these statuses. `requestUrl` hands back an
	// `arrayBuffer` regardless, so without the null-body rule every one of them would surface as a
	// TypeError from inside the shim -- and a 304 is what a conditional request gets on a good day.
	it.each([204, 205, 304])("gives status %i a null body rather than throwing", async (status) => {
		requested.answer = { status, headers: {}, arrayBuffer: new TextEncoder().encode("should not be here").buffer as ArrayBuffer };

		const response = await obsidianFetch("https://example.test/");

		expect(response.status).toBe(status);
		expect(await response.text()).toBe("");
	});

	// Characterisation, and a small correction to the list above it. `Response` refuses **any** status
	// below 200, body or no body -- so for 101 and 103 the null-body rule cannot help and the shim
	// throws a RangeError either way. Neither is reachable through `requestUrl` on an ordinary HTTPS
	// request (a 101 needs an upgrade the shim never asks for, and a 103 is an early hint the transport
	// consumes), so this is written down rather than handled: a guard for an unreachable case that
	// cannot work is worse than no guard, because it reads as one that does.
	it.each([101, 103])("cannot hand back status %i at all, whatever the body says", async (status) => {
		requested.answer = { status, headers: {}, arrayBuffer: new ArrayBuffer(0) };

		await expect(obsidianFetch("https://example.test/")).rejects.toThrow(RangeError);
	});

	it("keeps the body for a status that is allowed one, including a 200 with nothing in it", async () => {
		requested.answer = { status: 200, headers: {}, arrayBuffer: new ArrayBuffer(0) };

		expect(await (await obsidianFetch("https://example.test/")).text()).toBe("");
	});
});

// Issue #160. Why the bound is here and why it is eight: see `MAX_REQUESTS_IN_FLIGHT`. These two
// tests are what keep it there.
describe("how many it lets out at once", () => {
	/** Lets every queued promise callback run. */
	const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

	it("holds the request past the limit back until one of the others has answered", async () => {
		requested.held = [];
		const responses = Array.from({ length: MAX_REQUESTS_IN_FLIGHT + 2 }, (_, i) => obsidianFetch(`https://example.test/${i}`));
		await settle();
		expect(requested.calls).toHaveLength(MAX_REQUESTS_IN_FLIGHT);

		requested.held.shift()?.();
		await settle();
		expect(requested.calls).toHaveLength(MAX_REQUESTS_IN_FLIGHT + 1);

		while (requested.held.length > 0) {
			requested.held.shift()?.();
			await settle();
		}
		expect(await Promise.all(responses)).toHaveLength(MAX_REQUESTS_IN_FLIGHT + 2);
	});

	it("gives a slot back when the request fails, rather than leaking it", async () => {
		// A leaked slot per failure would stall the plugin for good after a handful of dropped
		// connections -- every later request waiting on a slot that nobody will give back.
		requested.failWith = new Error("net::ERR_CONNECTION_RESET");
		await Promise.allSettled(Array.from({ length: MAX_REQUESTS_IN_FLIGHT }, (_, i) => obsidianFetch(`https://example.test/${i}`)));
		requested.failWith = null;

		expect((await obsidianFetch("https://example.test/after")).status).toBe(200);
	});
});

// 2026-10-14: the cloud answered "503 Server Error ... Service error -27" for a few minutes, and the
// sync failed on the first request that met it.
describe("a moment of outage at reMarkable", () => {
	const ROOT = "https://eu.tectonic.remarkable.com/sync/v3/root";

	beforeEach(() => {
		vi.useFakeTimers();
		// The wait is the renderer's timer; read at call time, so it is the faked one.
		vi.stubGlobal("window", {
			setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
			clearTimeout: (id: number) => clearTimeout(id),
		});
		return () => {
			vi.unstubAllGlobals();
			vi.useRealTimers();
		};
	});

	it("reads from the cloud again after a 503 or a 502, and hands back what came then", async () => {
		requested.statuses = [503, 502];
		const response = obsidianFetch(ROOT);
		await vi.advanceTimersByTimeAsync(OUTAGE_RETRY_DELAYS_MS[0]);
		expect(requested.calls).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(OUTAGE_RETRY_DELAYS_MS[1]);

		expect((await response).status).toBe(200);
		expect(requested.calls.map((call) => call.url)).toEqual([ROOT, ROOT, ROOT]);
	});

	it("hands back the last answer when the outage outlasts the waits", async () => {
		requested.statuses = [504, 503, 503, 200];
		const response = obsidianFetch(ROOT);
		await vi.runAllTimersAsync();

		expect((await response).status).toBe(503);
		expect(requested.calls).toHaveLength(OUTAGE_RETRY_DELAYS_MS.length + 1);
	});

	it("asks only once for a write, for another server, and for an answer that is no outage", async () => {
		for (const [url, init, status] of [
			[ROOT, { method: "PUT" }, 503],
			["https://api.zotero.org/users/1/items", undefined, 503],
			["https://remarkable.com.example.test/", undefined, 503],
			[ROOT, undefined, 500],
		] as const) {
			requested.calls.length = 0;
			requested.statuses = [status];
			const response = obsidianFetch(url, init);
			await vi.runAllTimersAsync();
			expect((await response).status, url).toBe(status);
			expect(requested.calls, url).toHaveLength(1);
		}
	});
});

// 2026-11-02 and 2026-12-28: a sync sat at "scanning…" for minutes with the network idle and no error,
// waiting for an answer from the cloud that never came.
describe("a request reMarkable never answers", () => {
	const HOST = "https://eu.tectonic.remarkable.com";
	const MINUTE = 60_000;

	/** Follows a request without awaiting it: one that never settles has to fail an assertion, not hang the test. */
	function follow(request: Promise<Response>): { outcome: "waiting" | "answered" | Error } {
		const followed: { outcome: "waiting" | "answered" | Error } = { outcome: "waiting" };
		request.then(
			() => (followed.outcome = "answered"),
			(error: Error) => (followed.outcome = error),
		);
		return followed;
	}

	beforeEach(() => {
		requested.held = [];
		expectCloudAnswers();
		vi.useFakeTimers();
		vi.stubGlobal("window", {
			setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
			clearTimeout: (id: number) => clearTimeout(id),
		});
		return () => {
			vi.unstubAllGlobals();
			vi.useRealTimers();
		};
	});

	it("gives up on a read after a minute, as a connection failure", async () => {
		const read = follow(obsidianFetch(`${HOST}/sync/v4/root`));
		await vi.advanceTimersByTimeAsync(MINUTE - 1);
		expect(read.outcome).toBe("waiting");

		await vi.advanceTimersByTimeAsync(1);
		expect(read.outcome).toBeInstanceOf(Error);
		// What the failover to the tablet and the sentence the user reads both turn on.
		expect(isOfflineError(read.outcome)).toBe(true);
	});

	it("gives up on the session token too, though asking for it is a POST", async () => {
		const token = follow(obsidianFetch("https://webapp-prod.cloud.remarkable.engineering/token/json/2/user/new", { method: "POST" }));
		await vi.advanceTimersByTimeAsync(MINUTE);

		expect(token.outcome).toBeInstanceOf(Error);
	});

	it("gives the slot back, so the requests behind it go out", async () => {
		for (let i = 0; i < MAX_REQUESTS_IN_FLIGHT; i++) follow(obsidianFetch(`${HOST}/sync/v3/files/${i}`));
		await vi.advanceTimersByTimeAsync(0);
		requested.held = null;
		const next = follow(obsidianFetch(`${HOST}/sync/v3/files/next`));
		await vi.advanceTimersByTimeAsync(MINUTE - 1);
		expect(next.outcome).toBe("waiting");

		await vi.advanceTimersByTimeAsync(1);
		expect(next.outcome).toBe("answered");
	});

	it("sets no limit on registering a device, whose one-time code is spent once it arrives", async () => {
		const code = follow(obsidianFetch("https://webapp-prod.cloud.remarkable.engineering/token/json/2/device/new", { method: "POST", body: "{}" }));
		await vi.advanceTimersByTimeAsync(60 * MINUTE);

		expect(code.outcome).toBe("waiting");
		requested.held?.forEach((letGo) => letGo());
		await vi.advanceTimersByTimeAsync(0);
	});

	it("refuses every read once four minutes in a row brought no answer, until a new session starts", async () => {
		for (let minute = 0; minute < 4; minute++) {
			const read = follow(obsidianFetch(`${HOST}/sync/v4/root`));
			await vi.advanceTimersByTimeAsync(MINUTE);
			expect(read.outcome).toBeInstanceOf(Error);
		}
		requested.calls.length = 0;
		const refused = follow(obsidianFetch(`${HOST}/sync/v4/root`));
		await vi.advanceTimersByTimeAsync(0);
		expect(isOfflineError(refused.outcome)).toBe(true);
		expect(requested.calls).toHaveLength(0);

		expectCloudAnswers();
		requested.held = null;
		expect((await obsidianFetch(`${HOST}/sync/v4/root`)).status).toBe(200);
	});

	it("goes on asking as long as something is answered in between", async () => {
		for (let minute = 0; minute < 8; minute++) {
			follow(obsidianFetch(`${HOST}/sync/v3/files/${minute}`));
			await vi.advanceTimersByTimeAsync(MINUTE);
			if (minute % 3 !== 2) continue;
			requested.held = null;
			expect((await obsidianFetch(`${HOST}/sync/v4/root`)).status).toBe(200);
			requested.held = [];
		}
	});

	it("waits ten minutes for a PDF, an EPUB or a picture, which a slow line needs", async () => {
		for (const name of ["doc.pdf", "doc.epub", "doc/page/picture.png", "doc/page/picture.jpg", "doc/page/picture.jpeg"]) {
			const init = { headers: { "rm-filename": name } };
			const slow = follow(obsidianFetch(`${HOST}/sync/v3/files/slow`, init));
			await vi.advanceTimersByTimeAsync(10 * MINUTE - 1);
			expect(slow.outcome, name).toBe("waiting");
			requested.held?.shift()?.();
			await vi.advanceTimersByTimeAsync(0);
			expect(slow.outcome, name).toBe("answered");

			const dead = follow(obsidianFetch(`${HOST}/sync/v3/files/dead`, init));
			await vi.advanceTimersByTimeAsync(10 * MINUTE);
			expect(dead.outcome, name).toBeInstanceOf(Error);
			requested.held = [];
		}
	});

	it("sets no limit on an upload or on another server", async () => {
		// An upload given up on may still arrive, and the other servers' callers bring limits of their own.
		const upload = follow(obsidianFetch(`${HOST}/sync/v3/files/abc`, { method: "PUT", body: "x" }));
		const model = follow(obsidianFetch("http://127.0.0.1:1234/v1/chat/completions", { method: "POST", body: "{}" }));
		await vi.advanceTimersByTimeAsync(60 * MINUTE);

		expect(upload.outcome).toBe("waiting");
		expect(model.outcome).toBe("waiting");
		requested.held?.forEach((letGo) => letGo());
		await vi.advanceTimersByTimeAsync(0);
	});
});
