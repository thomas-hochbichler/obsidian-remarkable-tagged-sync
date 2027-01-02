// The half of the local backend that spawns `llama-mtmd-cli` (managed-local-llm-ocr spec §3.3, §5.8).
//
// Everything that decides a unit's status lives in `local-ocr-backend.ts`; this writes a PNG to a
// temp directory, runs one process over it, and turns whatever happened into one of three outcomes.

import { Platform } from "obsidian";
import { sanitizeTranscript } from "./llm-transcript";
import { classifyRun, type FinishedRun, LocalOcrBackend, type LocalPageOutcome, type LocalPageRunner } from "./local-ocr-backend";
import type { ModelGeneration } from "./local-model-artefacts";
import { readLocalModelSettings } from "./local-model-settings";
import { readLocalModelState, readLock, releaseLock, resolveLocalModel, writeLock } from "./local-model-runtime";
import { isTranscriptionInProgress, LOCK_HEARTBEAT_MS, PART_SUFFIX, type LocalModelPaths } from "./local-model-store";
import type { BackendSettings } from "./ocr-registry";

/** Tokens per page. 1024 covers the longest corpus page with room; a runaway loop is capped by it. */
const MAX_TOKENS = 1024;
/**
 * `--temp 0 --seed 42`. Two runs of the same page were byte-identical, and a re-run weeks later after
 * a model-cache eviction was byte-identical again -- so there is no re-run policy here, because there
 * is no non-determinism to police.
 */
const TEMPERATURE = "0";
const SEED = "42";

/** 14.9 s a page on an M2 Max, up to ~4 minutes derived on Windows arm64. Ten minutes is a hang. */
const PAGE_TIMEOUT_MS = 600_000;
/** The model writes a transcript, not a document; 16 MB of stdout is already pathological. */
const EXEC_MAX_BUFFER = 16 * 1024 * 1024;
/** What {@link spawnOnce} reports for a process killed by the OS. On macOS a first start dying this way is §5.8's signature. */
const SIGKILL_EXIT_CODE = 137;

function nodeRequire(id: "fs"): typeof import("fs");
function nodeRequire(id: "os"): typeof import("os");
function nodeRequire(id: "path"): typeof import("path");
function nodeRequire(id: "child_process"): typeof import("child_process");
function nodeRequire(id: string): unknown {
	if (!Platform.isDesktop) throw new Error("Tagged Sync: node modules are desktop-only");
	// eslint-disable-next-line @typescript-eslint/no-require-imports -- Deliberate: a static import would load node modules on mobile, where they do not exist.
	const loaded: unknown = require(id);
	return loaded;
}

/** What one spawn did, before {@link classifyRun} says what it means. */
type RunOutput = Omit<FinishedRun, "executablePresent">;

/** One `llama-mtmd-cli` run. Resolves with whatever the process did; rejects only when it never started. */
function spawnOnce(executable: string, args: string[]): Promise<RunOutput> {
	const { execFile } = nodeRequire("child_process");
	return new Promise((resolve, reject) => {
		execFile(executable, args, { maxBuffer: EXEC_MAX_BUFFER, timeout: PAGE_TIMEOUT_MS }, (error, stdout, stderr) => {
			if (!error) {
				resolve({ stdout, stderr, code: 0, timedOut: false });
				return;
			}
			const code = (error as NodeJS.ErrnoException & { code?: number | string }).code;
			// A string code (ENOENT, EACCES) means the process never ran; a number is its exit status.
			if (typeof code === "string") {
				reject(new Error(`${code}: ${error.message}`));
				return;
			}
			// `execFile`'s own timer kills the process, which leaves no exit status at all -- so without
			// this flag a timeout is indistinguishable from a crash, and the release gate found it being
			// read as the far more serious one.
			const timedOut = (error as { killed?: boolean }).killed === true;
			// A process somebody else killed has no exit status here either, only a signal: 137 is what a
			// shell makes of it.
			const killed = !timedOut && (error as { signal?: string | null }).signal === "SIGKILL";
			resolve({ stdout, stderr, code: typeof code === "number" ? code : killed ? SIGKILL_EXIT_CODE : null, timedOut });
		});
	});
}

/**
 * Strips the quarantine attribute once and retries, on the one symptom that means it (§5.8).
 *
 * Research 01 showed the case cannot arise through the plugin's own writes -- Obsidian sets no
 * `LSFileQuarantineEnabled`, so an `fs` write attaches no xattr -- so there is no probe and no cost in
 * the normal case. But Node has no API for extended attributes either, which leaves the symptom as the
 * only evidence available: a **first start dying with SIGKILL (137)** is the exact signature. A second
 * failure is a §8.2 case-1 runtime failure and is reported as one. The repair is plainly visible in
 * the source, which is the right side of §10's "do not obfuscate" line.
 */
async function repairQuarantine(executable: string): Promise<void> {
	const { execFile } = nodeRequire("child_process");
	await new Promise<void>((resolve) => {
		execFile("xattr", ["-d", "com.apple.quarantine", executable], { timeout: 10_000 }, () => resolve());
	});
}

/**
 * The invocation of §3.3, with one image per process and per-page results.
 *
 * `prompt` has no default: a margin note sent with the page prompt reads at more than twice the error
 * rate (see `NOTE_TRANSCRIPTION_PROMPT`), so every caller says which one it means.
 *
 * `signs` for a page read with the Actions prompt: Qwen's own presence penalty keeps the model from
 * writing one line start after another as "- ". Not for the other reads, whose published accuracy was
 * measured without it.
 *
 * `withoutAt` for a second reading that must not write an @ (`misread-at.ts`).
 *
 * Exported for its own test rather than exercised through a spawn: it is the one part of this file
 * that decides anything, and what it decides -- whether a context is pinned -- is the difference
 * between 7.99 GB and 42.82 GB of peak memory.
 */
export function pageArgs(paths: LocalModelPaths, imageFile: string, generation: ModelGeneration, prompt: string, signs = false, withoutAt = false): string[] {
	return [
		"-m",
		paths.modelFile,
		"--mmproj",
		paths.mmprojFile,
		"--image",
		imageFile,
		"-p",
		prompt,
		"-n",
		String(MAX_TOKENS),
		"--temp",
		TEMPERATURE,
		"--seed",
		SEED,
		...(signs ? ["--presence-penalty", "1.5"] : []),
		...(withoutAt ? generation.atTokens.flatMap((token) => ["--logit-bias", `${token}-100`]) : []),
		// Sizes the KV cache. Without it llama.cpp reads the model's own declared context, and a modern
		// vision model declares one big enough to be ruinous: Qwen3-VL-8B peaks at 42.82 GB unpinned
		// against 7.99 GB at 8192, for byte-identical output on all fifteen reference pages. One page is
		// one image plus at most `MAX_TOKENS` of answer, so nothing here ever needs more.
		...(generation.contextTokens === null ? [] : ["-c", String(generation.contextTokens)]),
		...(generation.encoderOnCpu ? ["--no-mmproj-offload"] : []),
	];
}

/**
 * The real page runner: one PNG in a throwaway temp directory, one process, one transcript.
 *
 * **Empty stdout is not a failure signal.** `llama-mtmd-cli` writes its version banner to *stderr*
 * and can exit 0 with nothing on stdout (ticket 08 §6), and a page can legitimately hold no legible
 * text -- so the transcript is read from stdout alone and an empty one is an empty page.
 */
function createRunner(paths: LocalModelPaths, generation: ModelGeneration): LocalPageRunner {
	const fs = nodeRequire("fs");
	const os = nodeRequire("os");
	const path = nodeRequire("path");
	let quarantineRepairAttempted = false;

	return async (image: Uint8Array, prompt: string, signs: boolean, withoutAt?: boolean): Promise<LocalPageOutcome> => {
		// The engine is the half antivirus takes (§5.7), and it can go between two pages of one sync.
		if (!fs.existsSync(paths.runtimeExecutable)) {
			return { kind: "runtime-broken", message: "the transcription engine is no longer on disk" };
		}

		const directory = fs.mkdtempSync(path.join(os.tmpdir(), "tagged-sync-local-"));
		const imageFile = path.join(directory, "page.png");
		// Held for the length of the spawn, and renewed while it runs: a page is 15 s on a Mac and a
		// derived 4 minutes on Windows, both of which outlast the 60 s a lock stays fresh for. Without
		// the heartbeat a second vault would find it stale mid-page and start its own 13 GB run.
		writeLock(paths, Date.now());
		const heartbeat = window.setInterval(() => writeLock(paths, Date.now()), LOCK_HEARTBEAT_MS);
		try {
			fs.writeFileSync(imageFile, image);
			const startedAt = Date.now();
			let run = await spawnOnce(paths.runtimeExecutable, pageArgs(paths, imageFile, generation, prompt, signs, withoutAt));

			if (run.code === SIGKILL_EXIT_CODE && !quarantineRepairAttempted && process.platform === "darwin") {
				quarantineRepairAttempted = true;
				await repairQuarantine(paths.runtimeExecutable);
				run = await spawnOnce(paths.runtimeExecutable, pageArgs(paths, imageFile, generation, prompt, signs, withoutAt));
			}

			const outcome = classifyRun({ ...run, executablePresent: fs.existsSync(paths.runtimeExecutable) });
			// The transcript is the one thing the classifier cannot produce: it holds no clock and does no
			// sanitising, so a successful run is finished here.
			if (outcome.kind !== "text") return outcome;
			return { kind: "text", text: sanitizeTranscript(run.stdout), durationMs: Date.now() - startedAt };
		} catch (error) {
			// execFile rejected: the process never started at all.
			return { kind: "runtime-broken", message: (error as Error).message };
		} finally {
			window.clearInterval(heartbeat);
			releaseLock(paths);
			fs.rmSync(directory, { recursive: true, force: true });
		}
	};
}

/**
 * Whether another vault is mid-**transcription** right now (§5.4).
 *
 * Two concurrent runs are 27 GB, so a sync that finds the lock held does not start. A *download*
 * holding the same lock is different and deliberately so: it lasts hours, and refusing to sync for
 * hours would cost renders, notes and highlights, which are the plugin's actual job. Hours with a
 * progress bar: write. Minutes with nothing on screen: wait.
 *
 * **The `.part` file is what tells the two jobs apart.** §5.4 fixes the lock's body as a timestamp
 * and nothing else, so it cannot name its own holder — but a download always has a `.part` open and
 * a transcription never does, which is the same discriminator §5.5 already uses to separate
 * `downloading` from the rest.
 */
export function isLocalModelBusy(paths: LocalModelPaths): boolean {
	const fs = nodeRequire("fs");
	return isTranscriptionInProgress(
		{
			lockHeldAtMs: readLock(paths),
			partPresent: fs.existsSync(paths.modelPart) || fs.existsSync(paths.mmprojPart),
			runtimePartPresent: hasRuntimePart(paths),
		},
		Date.now(),
	);
}

/**
 * Whether the engine archive is mid-download.
 *
 * The directory is *read* rather than one filename being rebuilt here. The archive's name comes from
 * `RUNTIME_ARTEFACTS` and changes with the platform and with every llama.cpp revision -- and a check
 * that has to be kept in step with a constant declared somewhere else is exactly how the engine half
 * of a download went unnoticed by this guard in the first place.
 */
function hasRuntimePart(paths: LocalModelPaths): boolean {
	const fs = nodeRequire("fs");
	try {
		return fs.readdirSync(paths.runtimeDir).some((name) => name.endsWith(PART_SUFFIX));
	} catch {
		// No engine directory yet, or it cannot be read: either way nothing is being written into it.
		return false;
	}
}

/**
 * Builds the adapter for one sync, or null when the model cannot run right now.
 *
 * Null is not a fallback signal here -- the registry entry turns it into an `unavailable` adapter of
 * its own id, because map constraint 11 forbids falling back to Vision: a silent Vision transcript is
 * written once and never revisited, since the sync skips a document whose device-side hash is
 * unchanged.
 */
export function createLocalOcrBackend(
	pluginId: string,
	settings: BackendSettings,
	onRuntimeFailure?: (message: string) => void,
): LocalOcrBackend | null {
	// The user's pick reaches the sync the same way it reaches the card: a preference, ignored the
	// moment the model it names is gone or too big for this machine.
	const resolved = resolveLocalModel(pluginId, readLocalModelSettings(settings).preferredModelDir);
	if (!resolved) return null;
	const { paths, generation } = resolved;
	if (readLocalModelState(paths, Date.now(), generation) !== "ready") return null;
	if (isLocalModelBusy(paths)) return null;
	return new LocalOcrBackend({ runPage: createRunner(paths, generation), settings, onRuntimeFailure, generation });
}
