import { type RawRemarkableApi, type RemarkableApi, session as remarkableSession } from "rmapi-js";
import { tolerateSlimContent } from "./remarkable-content";
import { tolerateLegacyMetadata } from "./remarkable-metadata";

/** The only way this plugin opens a cloud session -- see the three `tolerate…` functions for what they fix. */
export function openSession(sessionToken: string): RemarkableApi {
	const api = remarkableSession(sessionToken);
	tolerateEmptyListLines(api.raw);
	tolerateLegacyMetadata(api.raw);
	tolerateSlimContent(api.raw);
	return api;
}

/**
 * Some file lists in the cloud (`<id>.docSchema`, the account's own or a document's) hold an empty
 * line. rmapi-js throws on one, "line '' was not formatted correctly", which fails the listing of the
 * whole account (issue #328). ddvk's rmapi and rmfakecloud skip it.
 *
 * The line is taken out of the text and the parsing left to rmapi-js, so any other bad line, and an
 * entry count that does not agree, is still an error.
 */
function tolerateEmptyListLines(raw: RawRemarkableApi): void {
	raw.getText = async (ref) => {
		const text = new TextDecoder().decode(await raw.getHash(ref));
		return ref.id.endsWith(".docSchema") ? text.replace(/\n{2,}/g, "\n") : text;
	};
}
