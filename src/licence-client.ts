/**
 * The Polar half of the licence check — the only part of it that speaks HTTP.
 *
 * Polar's customer-portal endpoints take **no** authentication: they are documented as safe to call
 * "on a public client, like a desktop application", and the only identifier they need besides the
 * key is the organization id, which is public. That is why a licence check can ship inside a plugin
 * bundle at all — there is no secret to hide in it.
 *
 * Requests go through `obsidianFetch`, which wraps Obsidian's `requestUrl` (see `obsidian-fetch.ts`),
 * so there is no CORS problem and no new dependency.
 */

import type { ActivationResult, LicenceApi } from "./licence-check";
import type { LicenceOutcome } from "./licence-state";
import { type Fetch, obsidianFetch } from "./obsidian-fetch";

const POLAR_API = "https://api.polar.sh/v1/customer-portal/license-keys";

/**
 * The Polar API version every call asks for (issue #293).
 *
 * Without a `Polar-Version` header Polar answers with whatever version is current that day, so the
 * contract this file relies on -- 404 for every validate failure, 403 for both a full and a dead key
 * on activate, the `{ error, detail }` body, the `id` an activation returns -- would change under a
 * released plugin the day Polar promotes a new version (2027-01 on January 11, 2027), with no
 * release of ours involved. Pinned, a move to a newer version is a change here, made after checking
 * that version's reference, and shipped like any other. It must ship before Polar removes the pinned
 * version; if it does not, the check falls silent rather than revoking Pro (see `isKeyVerdict`).
 */
export const POLAR_API_VERSION = "2026-10";

/**
 * Public identifier of the Polar organization selling Tagged Sync Pro. Not a secret, and not a
 * credential: it only says which organization's keys to look up.
 */
export const POLAR_ORGANIZATION_ID = "e1f4bd71-6fb3-4f0f-a602-f42985a89e15";

/** Polar's wording for a key that exists and cannot be used. Read, never relied on — see below. */
const NOT_ACTIVE = "no longer active";

/** The documented `error` of every 404 Polar sends about a key (schema `ResourceNotFound`). */
const KEY_NOT_FOUND = "ResourceNotFound";

type ErrorBody = { error?: unknown; detail?: unknown };

/** The error body, or an empty one when it is not JSON. A body can be read once, so read it here. */
async function errorBody(response: Response): Promise<ErrorBody> {
	try {
		return (await response.json()) as ErrorBody;
	} catch {
		return {};
	}
}

/**
 * Whether the error body says what we are asking about.
 *
 * ⚠️ This reads an undocumented `detail` string, which is normally the wrong thing to build on. It is
 * acceptable in exactly this shape because of what it decides: **only which sentence a user reads.**
 * Every path that calls it refuses either way, and the match is positive rather than negative, so if
 * Polar rewords the message this falls back to the older, blunter wording rather than to a wrong
 * claim. Nothing about locking, unlocking or storing state depends on it.
 */
function detailSays(body: ErrorBody, phrase: string): boolean {
	return typeof body.detail === "string" && body.detail.includes(phrase);
}

/**
 * ⚠️ Whether a 404 is Polar's verdict on the key, or a 404 about something else (issue #299).
 *
 * Polar also answers 404 for an API version it does not know, and the pinned version is removed one
 * quarter after it stops being the default. That 404 carries no `error` (a live call on 2026-12-17
 * gave `{"detail":"Not Found"}`). Read as an unknown key it would revoke Pro for every buyer on the
 * same day. Unlike `detail`, `error` is documented, so a 404 without it is no answer at all.
 */
function isKeyVerdict(body: ErrorBody): boolean {
	return body.error === KEY_NOT_FOUND;
}

/** A 404 from validate: Polar answers the same for a key that never existed and one that is dead. */
async function deadKeyReason(response: Response): Promise<LicenceOutcome> {
	const body = await errorBody(response);
	if (!isKeyVerdict(body)) return "unreachable";
	return detailSays(body, NOT_ACTIVE) ? "withdrawn" : "unknown-key";
}

/**
 * How long a licence call may take before the sync stops waiting for it.
 *
 * There was no limit at all, and the shape of that bug is worth keeping: `refreshLicenceIfGated` is
 * **awaited on the sync path**, so a Polar server that accepts the connection and never answers did
 * not fail the licence check -- it hung the sync, with the status bar spinning and no way out but
 * closing Obsidian. Every failure this file already handles is a server that answers *something*.
 *
 * Ten seconds: long enough for a slow connection to a working server, short enough that somebody who
 * hit it presses Sync again rather than filing a bug about a frozen plugin. A timeout answers
 * `unreachable`, which is the outcome that keeps Pro working on the last good verdict.
 */
export const LICENCE_TIMEOUT_MS = 10_000;

/**
 * Stops waiting after `ms`, and rejects.
 *
 * The request itself is abandoned rather than cancelled: `fetch` here is `obsidianFetch`, which is
 * Obsidian's `requestUrl`, and that has no abort of its own, so an `AbortSignal` would be accepted and
 * ignored. What matters is that the *caller* stops waiting -- an abandoned socket costs nothing next
 * to a sync that never ends.
 */
export async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
	let timer: number | undefined;
	try {
		return await Promise.race([
			work,
			new Promise<never>((_resolve, reject) => {
				// `window`, not the bare global: a timer created on the main window does not fire in a
				// popout, which is the whole of `obsidianmd/prefer-window-timers`.
				timer = window.setTimeout(() => reject(new Error(`the licence server did not answer within ${ms} ms`)), ms);
			}),
		]);
	} finally {
		if (timer !== undefined) window.clearTimeout(timer);
	}
}

export function createPolarLicenceApi(
	organizationId: string = POLAR_ORGANIZATION_ID,
	fetchImpl: Fetch = obsidianFetch,
	timeoutMs: number = LICENCE_TIMEOUT_MS,
): LicenceApi {
	const post = async (path: string, body: Record<string, unknown>): Promise<Response> =>
		withTimeout(
			fetchImpl(`${POLAR_API}/${path}`, {
				method: "POST",
				headers: { "Content-Type": "application/json", "Polar-Version": POLAR_API_VERSION },
				body: JSON.stringify({ organization_id: organizationId, ...body }),
			}),
			timeoutMs,
		);

	return {
		/**
		 * ⚠️ Two calls, and the second one is the whole reason this function exists.
		 *
		 * Polar answers **404 for every failure** on validate: a key that never existed, a key
		 * withdrawn after a refund, an expired key, and an activation that someone has freed all look
		 * identical. Acting on that directly would mean choosing between two wrong behaviours — lock a
		 * buyer out because a stranger freed their slot (`deactivate` needs no authentication), or
		 * never lock anyone because a revocation cannot be told apart from it.
		 *
		 * So a 404 is followed by a validate **without** the activation id. Polar only checks an
		 * activation when one is sent, so this asks the narrower question: is the *key* still alive?
		 * An answer means the key is fine and only the activation is gone.
		 */
		async validate(key, activationId): Promise<LicenceOutcome> {
			const first = await post("validate", { key, activation_id: activationId });
			if (first.ok) return "valid";
			if (first.status !== 404) return "unreachable";

			const keyAlone = await post("validate", { key });
			if (keyAlone.ok) return "unknown-activation";
			if (keyAlone.status === 404) return await deadKeyReason(keyAlone);
			return "unreachable";
		},

		/**
		 * ⚠️ 403 is two different answers, and they need different sentences.
		 *
		 * Polar refuses an activation with 403 both when all 50 slots are taken and when the key is no
		 * longer active — `activate` checks `is_active()` and raises the same status either way. Read
		 * as "the limit is full", someone whose licence was withdrawn after a refund is told their key
		 * is on fifty devices, which is untrue and points at a fix that does not exist.
		 *
		 * The body says which. See {@link detailSays} for why reading it is acceptable here.
		 */
		async activate(key, label): Promise<ActivationResult> {
			const response = await post("activate", { key, label });
			if (response.ok) {
				const body = (await response.json()) as { id?: unknown };
				if (typeof body.id !== "string") return { outcome: "unreachable" };
				return { outcome: "valid", activationId: body.id };
			}
			if (response.status === 404) {
				return { outcome: isKeyVerdict(await errorBody(response)) ? "unknown-key" : "unreachable" };
			}
			// The remaining 403 causes are all about activations, so an unreadable body lands on the
			// limit message -- which is what this said before the body was read at all.
			if (response.status === 403) {
				return { outcome: detailSays(await errorBody(response), NOT_ACTIVE) ? "withdrawn" : "activation-limit" };
			}
			return { outcome: "unreachable" };
		},

		/** Frees this vault's slot. Answers 204 with no body; a failure is the caller's to shrug off. */
		async deactivate(key, activationId): Promise<void> {
			await post("deactivate", { key, activation_id: activationId });
		},
	};
}
