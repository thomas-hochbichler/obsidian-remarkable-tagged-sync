// Actions (Pro): the tasks a handwritten page marks with a sign, listed at the top of its note.
//
// Spec: `docs/specs/actions-from-signs.md`. The extraction is code over the transcript, never a
// second model call; what makes it possible is the sign-keeping prompt in `llm-transcript.ts`.

import type { Entitlement } from "./licence-state";

/**
 * The Actions gate: whether this vault may have Actions at all. The one place that reads the tier
 * for it -- the sync, the prompt and the settings tab ask here (`TIER_READERS`).
 */
export function actionsAllowed(entitlement: Entitlement): boolean {
	return entitlement.tier !== "free";
}

/**
 * Whether a run reads pages for Actions: the switch is on and the gate lets it through. Asked once per
 * run, like the frontmatter gate, so the prompt and the block agree for the whole run.
 */
export function actionsOn(switchOn: boolean, entitlement: Entitlement): boolean {
	return switchOn && actionsAllowed(entitlement);
}
