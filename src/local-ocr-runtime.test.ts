import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Platform } from "../tests/stubs/fake-obsidian";
import { MODEL_GENERATIONS } from "./local-model-artefacts";
import type { LocalModelPaths } from "./local-model-store";
import { createLocalOcrBackend } from "./local-ocr-runtime";
import type { RmPage } from "./rm-parser";

// The half of the local backend that starts a process. `local-ocr-backend.test.ts` hands the adapter
// ready-made outcomes; nothing ran the code that produces them.
//
// **A real process, not a fake `execFile`.** The engine is a five-line shell script in a temporary
// directory, so what a crash, a kill or a missing file looks like is Node's answer and not this
// file's guess. The one exception is the ten-minute timeout, which no test can wait for.

const nodeRequire = createRequire(import.meta.url);
const childProcess = nodeRequire("node:child_process") as typeof import("child_process");
const realExecFile = childProcess.execFile;

const installed = vi.hoisted(() => ({ resolved: null as unknown }));
vi.mock("./local-model-runtime", async (importOriginal) => ({
	...(await importOriginal<typeof import("./local-model-runtime")>()),
	// Where the model lives on this machine is the only thing answered for; its state and its lock are
	// read off the disk by the real functions.
	resolveLocalModel: () => installed.resolved,
}));

const GENERATION = { ...MODEL_GENERATIONS[0], modelBytes: 5, mmprojBytes: 6 };

let root: string;
let paths: LocalModelPaths;
/** Where the engine script notes the image it was given, once per start. */
let seen: string;

/** Installs an engine that notes its image and then runs `body`. */
function engine(body: string): void {
	fs.writeFileSync(paths.runtimeExecutable, `#!/bin/sh\necho "$6" >> '${seen}'\n${body}\n`, { mode: 0o755 });
}

/** The image files the engine was started with, in order. */
function images(): string[] {
	return fs.existsSync(seen) ? fs.readFileSync(seen, "utf8").trim().split("\n") : [];
}

/** A page with one stroke, which is all the rasterizer needs to produce an image. */
function page(): RmPage {
	const point = (at: number) => ({ x: at, y: at, speed: 0, direction: 0, width: 2, pressure: 1 });
	return { layers: [{ id: "l", name: null, strokes: [{ penType: 2, color: 0, width: 2, points: [point(0), point(10)] }] }] } as unknown as RmPage;
}

/** Nothing outlives a page: not the lock another vault waits on, not the picture of somebody's handwriting. */
function expectNothingLeftBehind(): void {
	expect(fs.existsSync(paths.lockFile)).toBe(false);
	expect(images()).not.toHaveLength(0);
	for (const image of images()) expect(fs.existsSync(path.dirname(image))).toBe(false);
}

beforeEach(() => {
	Platform.isDesktop = true;
	vi.stubGlobal("window", { setInterval, clearInterval });
	root = fs.mkdtempSync(path.join(os.tmpdir(), "tagged-sync-runner-"));
	seen = path.join(root, "seen");
	paths = {
		root,
		runtimeDir: path.join(root, "runtime"),
		runtimeExecutable: path.join(root, "runtime", "llama-mtmd-cli"),
		modelDir: path.join(root, "model"),
		modelFile: path.join(root, "model", "model.gguf"),
		mmprojFile: path.join(root, "model", "mmproj.gguf"),
		verifiedMarker: path.join(root, "model", "verified"),
		corruptMarker: path.join(root, "model", "corrupt"),
		lockFile: path.join(root, "model", "lock"),
		modelPart: path.join(root, "model", "model.gguf.part"),
		mmprojPart: path.join(root, "model", "mmproj.gguf.part"),
	};
	fs.mkdirSync(paths.runtimeDir);
	fs.mkdirSync(paths.modelDir);
	fs.writeFileSync(paths.modelFile, "12345");
	fs.writeFileSync(paths.mmprojFile, "123456");
	fs.writeFileSync(paths.verifiedMarker, "");
	installed.resolved = { paths, generation: GENERATION };
});

afterEach(() => {
	(childProcess as { execFile: unknown }).execFile = realExecFile;
	vi.unstubAllGlobals();
	fs.rmSync(root, { recursive: true, force: true });
	Platform.isDesktop = false;
});

describe("reading a page with the engine", () => {
	it("hands over the picture under the lock, and returns stdout without the engine's banner", async () => {
		engine(`echo "version: 1234" >&2\n[ -s "$6" ] && [ -f '${paths.lockFile}' ] && echo "Buy milk"`);

		const result = await createLocalOcrBackend("tagged-sync", {})!.recognize([page()]);

		expect(result).toMatchObject({ status: "ok", text: "Buy milk" });
		expectNothingLeftBehind();
	});

	it("takes silence from a healthy engine for an empty page, not for a failure", async () => {
		engine("exit 0");
		const broken = vi.fn();

		const result = await createLocalOcrBackend("tagged-sync", {}, broken)!.recognize([page()]);

		expect(result.pages).toEqual([{ status: "skipped", text: "" }]);
		expect(broken).not.toHaveBeenCalled();
	});

	it("gives up one page the engine crashed on half-way, and still reads the next", async () => {
		engine(`if [ "$(wc -l < '${seen}')" -eq 1 ]; then echo "half a"; exit 3; fi\necho "Second page"`);
		const broken = vi.fn();

		const result = await createLocalOcrBackend("tagged-sync", {}, broken)!.recognize([page(), page()]);

		expect(result.pages).toEqual([
			{ status: "failed", text: "" },
			{ status: "ok", text: "Second page" },
		]);
		expect(result.warnings).toEqual(["a page could not be transcribed: the engine exited with 3"]);
		expect(broken).not.toHaveBeenCalled();
		expectNothingLeftBehind();
	});

	it("calls the engine broken when it stops at once with nothing to say, quoting its last line", async () => {
		engine("echo loading >&2\necho 'missing library' >&2\nexit 1");
		const broken = vi.fn();

		const result = await createLocalOcrBackend("tagged-sync", {}, broken)!.recognize([page(), page()]);

		expect(result).toMatchObject({ status: "unavailable", pages: null, retryable: true });
		expect(broken).toHaveBeenCalledExactlyOnceWith("the engine exited with 1: missing library");
		expect(images()).toHaveLength(1);
		expectNothingLeftBehind();
	});

	it("calls the engine broken when the system refuses to start it, and releases the lock", async () => {
		engine("echo never");
		fs.chmodSync(paths.runtimeExecutable, 0o644);
		const broken = vi.fn();

		const result = await createLocalOcrBackend("tagged-sync", {}, broken)!.recognize([page()]);

		expect(result.status).toBe("unavailable");
		expect(broken).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("EACCES"));
		expect(fs.existsSync(paths.lockFile)).toBe(false);
	});

	it("notices an engine that antivirus took between two pages", async () => {
		engine('echo "First page"\nrm "$0"');
		const broken = vi.fn();

		const result = await createLocalOcrBackend("tagged-sync", {}, broken)!.recognize([page(), page()]);

		expect(result.status).toBe("unavailable");
		expect(broken).toHaveBeenCalledExactlyOnceWith("the transcription engine is no longer on disk");
		expectNothingLeftBehind();
	});

	it("gives up a page after ten minutes without calling the engine broken", async () => {
		engine("echo never");
		const timeouts: (number | undefined)[] = [];
		// The shape Node reports when its own timer killed the process: no exit status, `killed` set.
		(childProcess as { execFile: unknown }).execFile = (_file: string, _args: string[], options: { timeout?: number }, done: (error: unknown, stdout: string, stderr: string) => void) => {
			timeouts.push(options.timeout);
			done(Object.assign(new Error("Command failed"), { code: null, killed: true, signal: "SIGTERM" }), "", "");
		};
		const broken = vi.fn();

		const result = await createLocalOcrBackend("tagged-sync", {}, broken)!.recognize([page()]);

		expect(timeouts).toEqual([600_000]);
		expect(result.pages).toEqual([{ status: "failed", text: "" }]);
		expect(result.warnings?.[0]).toContain("longer than ten minutes");
		expect(broken).not.toHaveBeenCalled();
		expect(fs.existsSync(paths.lockFile)).toBe(false);
	});
});

// macOS kills a quarantined binary on its first start. The engine script kills itself the same way.
describe("an engine macOS kills as it starts", () => {
	const platform = process.platform;
	/** The files whose quarantine mark was stripped. */
	let repaired: string[];

	beforeEach(() => {
		Object.defineProperty(process, "platform", { value: "darwin" });
		repaired = [];
		(childProcess as { execFile: unknown }).execFile = (file: string, args: string[], options: object, done: (error: Error | null, stdout: string, stderr: string) => void) => {
			if (file !== "xattr") return realExecFile(file, args, options, done);
			repaired.push(args.join(" "));
			done(null, "", "");
		};
	});

	afterEach(() => {
		Object.defineProperty(process, "platform", { value: platform });
	});

	it("strips the quarantine mark, starts it again, and reads the page", async () => {
		engine(`[ "$(wc -l < '${seen}')" -eq 1 ] && kill -9 $$\necho "Buy milk"`);
		const broken = vi.fn();

		const result = await createLocalOcrBackend("tagged-sync", {}, broken)!.recognize([page()]);

		expect(repaired).toEqual([`-d com.apple.quarantine ${paths.runtimeExecutable}`]);
		expect(result).toMatchObject({ status: "ok", text: "Buy milk" });
		expect(broken).not.toHaveBeenCalled();
		expectNothingLeftBehind();
	});

	it("tries that once, then calls the engine broken", async () => {
		engine("kill -9 $$");
		const broken = vi.fn();

		const result = await createLocalOcrBackend("tagged-sync", {}, broken)!.recognize([page()]);

		expect(repaired).toHaveLength(1);
		expect(images()).toHaveLength(2);
		expect(result.status).toBe("unavailable");
		expect(broken).toHaveBeenCalledOnce();
		expectNothingLeftBehind();
	});
});

describe("whether there is a local backend to run at all", () => {
	it("offers none while the engine is missing, though the model is complete", () => {
		expect(createLocalOcrBackend("tagged-sync", {})).toBeNull();
	});

	it("offers none while another vault is transcribing", () => {
		engine("echo text");
		expect(createLocalOcrBackend("tagged-sync", {})).not.toBeNull();

		fs.writeFileSync(paths.lockFile, String(Date.now()));

		expect(createLocalOcrBackend("tagged-sync", {})).toBeNull();
	});
});
