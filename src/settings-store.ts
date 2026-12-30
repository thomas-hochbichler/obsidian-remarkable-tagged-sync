/**
 * `data.json`, as this plugin reads it.
 *
 * There is no schema version here and that is a decision, not an omission. Three facts make a version
 * stamp worse than the shape-driven migration below:
 *
 * 1. **`onload` never writes.** Every one of the plugin's `saveData` calls sits behind a user action.
 *    Loading migrates in memory and saves nothing, so a stamp would only reach the disk on the first
 *    action that happens to persist -- a user who upgrades and syncs nothing keeps a versionless file
 *    indefinitely. A version that is absent for an unbounded time cannot be required, cannot be
 *    trusted, and cannot be the thing a migration branches on.
 * 2. **This `data.json` is an explicitly synced file.** The licence lives in it precisely so that one
 *    vault is one activation wherever it is opened -- which means two installs on *different plugin
 *    versions* sharing one file through Obsidian Sync is supported, not hypothetical. A shape-driven
 *    read survives that in both directions; a version number invites the older install to refuse.
 * 3. Every field already has a defined answer for "absent". The migration is therefore **total** and
 *    **idempotent**, and those two properties are what its tests assert instead of a version.
 */

import { actionsHeading, DEFAULT_ACTIONS_HEADING, DEFAULT_SIGN_TABLE, isDefaultWithoutBoxes, isSignTable, type SignRow, tagRefusal } from "./actions";
import { DEFAULT_ATTACHMENTS_FOLDER } from "./attachment-writer";
import { type DateOrderChoice, isDateOrderChoice } from "./due-dates";
import { type LicenceState, NO_LICENCE } from "./licence-state";
import { type OcrBackend as OcrBackendId, parentFolder } from "./note-builder";
import type { BackendSettings } from "./ocr-registry";
import { DEFAULT_SSH_SETTINGS, type SshSettings } from "./ssh-transport";
import type { StoredHashes } from "./ssh-hash-cache";
import { DEFAULT_TODOIST_SETTINGS, migrateTodoist, migrateTodoistTasks, type TodoistSettings } from "./todoist-connection";
import type { TodoistState } from "./todoist-exchange";
import { DEFAULT_READWISE_SETTINGS, type ReadwiseSettings, type StoredReadwiseBooks } from "./readwise-state";
import { DEFAULT_VAULT_SEND_SETTINGS, migrateVaultSend, type VaultSendSettings } from "./vault-send-settings";
import type { StoredVaultSends } from "./vault-sends";
import type { StoredZoteroLinks } from "./zotero-links";
import { DEFAULT_ZOTERO_SETTINGS, type ZoteroSettings } from "./zotero-settings";
import { EMPTY_SYNC_INDEX, type SyncIndex, type SyncIndexRow } from "./sync-engine";
import type { TransportId } from "./transport";
import { mappingFingerprint, type TagFolderMap } from "./tag-router";

/** Opt-in background sync (auto-sync spec §"Settings & data model"). */
export interface AutoSyncSettings {
	/** Master toggle; default off. */
	enabled: boolean;
	/** Interval backstop in hours; `null` means on-launch only (interval disabled). */
	intervalHours: number | null;
	/** Durable one-time consent to auto-run a metered cloud backend; default off. */
	autoTranscribeMetered: boolean;
}

export const DEFAULT_AUTO_SYNC: AutoSyncSettings = {
	enabled: false,
	intervalHours: 6,
	autoTranscribeMetered: false,
};

export interface TaggedSyncData {
	deviceToken: string | null;
	/** Where a sync reads from first (SSH transport spec §4). */
	primaryTransport: TransportId;
	/**
	 * What it tries when the primary does not answer, or `null` for "then it failed".
	 *
	 * A pair rather than one setting because the two sources are genuinely interchangeable here: they
	 * emit the same hashes, so falling back costs nothing and re-rendering nothing.
	 */
	fallbackTransport: TransportId | null;
	/** The paired device: address, key, pinned host key. The root password is never among these. */
	ssh: SshSettings;
	/**
	 * `path size mtime` -> sha256 for the device's files. Opaque here; only the SSH transport reads
	 * inside it. Written back pruned after every run, so it tracks the device rather than growing.
	 */
	sshHashes: StoredHashes;
	/** The two Zotero connections, and the keys the desktop app has granted (Zotero spec §2.1). */
	zotero: ZoteroSettings;
	/**
	 * Which reMarkable document is which Zotero PDF, by document uuid (Zotero spec §2.2). Opaque
	 * here; only `zotero-links.ts` reads inside it, and it validates one entry at a time so that a
	 * link written by a newer install is carried across this one rather than dropped by it.
	 *
	 * The pair is `ssh` and `sshHashes` again: one block the user filled in, one the plugin keeps.
	 */
	zoteroLinks: StoredZoteroLinks;
	/**
	 * Which tablet documents this vault sent, and from which file, by document uuid (send spec §5).
	 * Opaque here, like `zoteroLinks`; only `vault-sends.ts` reads inside it.
	 */
	vaultSends: StoredVaultSends;
	/** The *Send from the vault* group's rows, and the screen the synced pages declared (send spec §7). */
	vaultSend: VaultSendSettings;
	tagFolderMap: TagFolderMap;
	syncIndex: SyncIndex;
	ocrBackend: OcrBackendId;
	/**
	 * Each backend's own settings blob, keyed by backend id and remembered across backend switches
	 * (multi-provider spec §4). Opaque here -- only the backend that owns a blob reads inside it.
	 */
	llmProviders: Record<string, BackendSettings>;
	/** Set once the platform "no transcription here" notice has been shown, so it never nags again (spec §6.2). */
	ocrUnavailableNoticeShown: boolean;
	/** Set once `markLegacyOcrLosses` has looked through the vault -- see there for why only once. */
	legacyOcrLossesMarked: boolean;
	autoSync: AutoSyncSettings;
	/** ISO timestamp of the last *completed* sync (manual or auto); drives the interval backstop. */
	lastSyncAt: string | null;
	/** Vault folder for rendered PDFs (spec §8: configurable, default `tagged-sync/attachments`). Stored raw; normalized at use. */
	attachmentsFolder: string;
	/**
	 * F20. Handwritten margin notes on annotated PDFs, off by default: transcribing them spawns an OCR
	 * process per note, and a transcription of someone's own handwriting is not something to write into
	 * their vault unasked.
	 */
	marginNotes: boolean;
	/**
	 * Frontmatter properties (Pro), off by default even for buyers: enabling runs a backfill pass
	 * that touches every synced note, and a plugin update must never do that unasked. The explicit
	 * click in settings is the consent.
	 */
	frontmatter: boolean;
	/**
	 * Notebook background (Pro), off by default: a notebook's PDF is drawn with what its pages' templates
	 * print. Turning it on draws every notebook's PDF again, which is never done unasked.
	 */
	notebookBackground: boolean;
	/** Whether the last sync drew backgrounds; absent until one did (`settleNotebookBackground`). */
	notebookBackgroundDrawn?: boolean;
	/** The tablet's own templates that backgrounds were asked for and the plugin cannot draw, since the switch last moved. */
	undrawnTemplates?: string[];
	/**
	 * Actions (Pro), off by default: with it on, a handwritten page is read with the sign-keeping prompt
	 * and its note lists the page's tasks. A different prompt is a change to every reading, so it is
	 * never switched on unasked.
	 */
	actions: boolean;
	/**
	 * How Actions reads a slash date whose two numbers could both be the month: the system's order
	 * ("automatic", the default), or day or month first.
	 */
	dateOrder: DateOrderChoice;
	/**
	 * The user's notation for Actions, row by row, in the order the settings show it: which sign makes an
	 * open or a done task, and with which tag. Its signs reach the prompt; its kinds and tags only the
	 * extraction.
	 */
	signTable: readonly SignRow[];
	/**
	 * The default table's two boxes were offered to this vault, so a table without them is the user's
	 * choice from here on. Absent in a file written before they were in the default.
	 */
	boxSignsAdded: true;
	/** The heading of the Actions block. The block is found by its markers, so a new heading keeps the ticks. */
	actionsHeading: string;
	/** The tag every task under Actions gets besides its own, `#` and all; null for none. */
	actionsTag: string | null;
	/** *Actions in books and articles*: whether a sign in the margin of a page to read gives a task too. */
	actionsInBooks: boolean;
	/**
	 * Whether switching Actions on has asked to read the handwritten pages already synced again. Asked
	 * once, so a switch turned off and on again, or a restart, asks nothing.
	 */
	actionsQuestionAsked: boolean;
	/**
	 * The Pro licence, beside `deviceToken` because that is where this vault's other credential
	 * already lives. In a synced vault these fields travel to the other machine, which is correct:
	 * one vault is one activation, wherever it is opened.
	 */
	licence: LicenceState;
	/** The Readwise section's rows (Readwise spec §2). */
	readwise: ReadwiseSettings;
	/**
	 * What Readwise should hold from us and what it does, by reMarkable document uuid (Readwise spec
	 * §3). Opaque here, like `zoteroLinks`; only `readwise-state.ts` reads inside it.
	 */
	readwiseBooks: StoredReadwiseBooks;
	/** 12 hex of SHA-256 of the token the books belong to (Readwise spec §11 P4). */
	readwiseAccount?: string;
	/** The fingerprint it replaced on the last account switch, which is how two computers on two accounts are told from a switch (§11 P4). */
	readwiseAccountBefore?: string;
	/** Two computers on two accounts were detected; the push stays stopped (§11 P4). */
	readwiseAccountClash?: true;
	/** The backfill for the current recording has been started (Readwise spec §5). */
	readwiseRecording?: true;
	/** The Todoist page's rows (Todoist spec). */
	todoist: TodoistSettings;
	/** The tasks in Todoist, by note, and how far it has told us (`TodoistState`). Only the exchange reads inside it. */
	todoistTasks: TodoistState;
	/** What *Your notes on PDFs* said at the last sync; absent until one recorded it (`settleMarginNotesChoice`). */
	marginNotesSynced?: boolean;
	/** What the two *Into Zotero* switches said at the last sync; absent until one recorded it (`settleZoteroSwitches`). */
	zoteroSwitchesSynced?: { writeText: boolean; addRender: boolean };
	/** Whether the *What's new* tab opens by itself after a feature update. What was shown is kept per computer, not here. */
	showWhatsNew: boolean;
}

/** Read field by field, never handed out whole -- see the `syncIndex` note in `migrateSettings`. */
export const DEFAULT_DATA: TaggedSyncData = {
	deviceToken: null,
	primaryTransport: "cloud",
	fallbackTransport: null,
	ssh: DEFAULT_SSH_SETTINGS,
	sshHashes: {},
	zotero: DEFAULT_ZOTERO_SETTINGS,
	zoteroLinks: {},
	vaultSends: {},
	vaultSend: DEFAULT_VAULT_SEND_SETTINGS,
	tagFolderMap: {},
	syncIndex: EMPTY_SYNC_INDEX,
	// Placeholder only -- the effective default is platform-derived on load (multi-provider spec §7).
	ocrBackend: "vision",
	llmProviders: {},
	ocrUnavailableNoticeShown: false,
	legacyOcrLossesMarked: false,
	autoSync: DEFAULT_AUTO_SYNC,
	lastSyncAt: null,
	attachmentsFolder: DEFAULT_ATTACHMENTS_FOLDER,
	marginNotes: false,
	frontmatter: false,
	notebookBackground: false,
	actions: false,
	dateOrder: "automatic",
	signTable: DEFAULT_SIGN_TABLE,
	boxSignsAdded: true,
	actionsHeading: DEFAULT_ACTIONS_HEADING,
	actionsTag: null,
	actionsInBooks: false,
	actionsQuestionAsked: false,
	licence: NO_LICENCE,
	readwise: DEFAULT_READWISE_SETTINGS,
	readwiseBooks: {},
	todoist: DEFAULT_TODOIST_SETTINGS,
	todoistTasks: { notes: {} },
	showWhatsNew: true,
};

/**
 * The two things the migration is not allowed to work out for itself. Both are module state at the
 * call site, and both would make this unit untestable in the way that matters:
 *
 * - the registry is populated by **side-effect imports** (`vision-register`, `llm-register`, …), so a
 *   test importing this file alone would see an empty registry and watch every stored backend get
 *   coerced -- a green test proving nothing.
 * - the platform default is a `Platform`/`os` read, which a unit test cannot move. Injected, both of
 *   its branches are one argument.
 */
export interface SettingsEnv {
	/** Is this an OCR backend this build still knows? */
	isKnownBackend: (id: unknown) => boolean;
	/** What an unknown or absent backend becomes -- platform-derived (multi-provider spec §7). */
	defaultBackend: OcrBackendId;
}

function isTransportId(value: unknown): value is TransportId {
	return value === "cloud" || value === "ssh";
}

/** What `loadData()` may hand back: anything, plus the one key that was renamed. */
type SavedData = (Partial<TaggedSyncData> & { ocrBackendChoice?: unknown }) | null | undefined;

/**
 * Gives every active row written before `SyncIndexRow.folder` existed the folder its note was
 * written under, once, so a mapping re-targeted later can be told from a note the user moved (#101).
 *
 * The index says which settings it was last synced with. When they are still the current ones,
 * nothing was re-targeted since, so the note was written under today's mapping -- wherever the
 * user has moved it since. When they differ, a re-target may be pending, and the old release could
 * only have written the note under its then-mapping: the path is the witness, and the next sync
 * moves the note. A user who moved notes *and* re-targeted under the old release has them moved
 * home one last time on that sync -- the one window in which the index cannot tell.
 *
 * Idempotent, and it never touches a row that already carries the field, is not active, or whose
 * tag is no longer mapped (that row is on the orphan path).
 */
export function stampRowFolders(index: SyncIndex, tagFolderMap: TagFolderMap): SyncIndex {
	const settled = index.mappings === mappingFingerprint(tagFolderMap);
	const rows: Record<string, SyncIndexRow> = {};
	for (const [key, row] of Object.entries(index.rows)) {
		if (row.folder !== undefined || row.status !== "active" || tagFolderMap[row.tag] === undefined) {
			rows[key] = row;
			continue;
		}
		rows[key] = { ...row, folder: settled ? tagFolderMap[row.tag] : parentFolder(row.notePath) };
	}
	return { ...index, rows };
}

/**
 * Reads a stored `data.json` into the shape the plugin runs on. **Total** -- every input, including
 * `null`, a string and an array, produces a complete object -- and **idempotent**, so a file this
 * has already migrated migrates to itself.
 */
export function migrateSettings(saved: unknown, env: SettingsEnv): TaggedSyncData {
	// Optional chaining is what makes this total: every non-object input answers `undefined` to every
	// field, so junk and absence take the same path rather than needing a guard of their own.
	const stored = saved as SavedData;
	// Old installs stored the choice under `ocrBackendChoice`, so "vision" survives; the retired
	// "llm-vision"/"tesseract" reset (multi-provider spec §7). The old single `llmVisionApiKey` is
	// dropped by not carrying it forward -- users re-enter their key once under the per-provider model.
	const savedBackend = stored?.ocrBackend ?? stored?.ocrBackendChoice;
	// A file written before the SSH transport existed has neither field, and "cloud, no fallback" is
	// exactly what such a vault was doing -- so the absent case needs no branch of its own.
	//
	// Named before the object because the fallback is checked against it. Comparing against the raw
	// stored value instead let an unreadable primary through: `{primary: "nonsense", fallback:
	// "cloud"}` resolved the primary to "cloud" and then kept the fallback, leaving both the same.
	// The run survived it -- `transportChain` re-checks -- but the settings dropdown was handed a
	// value it does not offer.
	const primaryTransport: TransportId = isTransportId(stored?.primaryTransport) ? stored.primaryTransport : "cloud";
	return {
		deviceToken: stored?.deviceToken ?? DEFAULT_DATA.deviceToken,
		primaryTransport,
		// Never the same as the primary: a fallback to where the run just failed is a second attempt
		// dressed as a recovery, and it would double every timeout.
		fallbackTransport:
			isTransportId(stored?.fallbackTransport) && stored.fallbackTransport !== primaryTransport
				? stored.fallbackTransport
				: null,
		ssh: { ...DEFAULT_SSH_SETTINGS, ...stored?.ssh },
		sshHashes: stored?.sshHashes ?? {},
		zotero: { ...DEFAULT_ZOTERO_SETTINGS, ...stored?.zotero },
		// Carried whole, like `sshHashes` and `llmProviders` above it: this file is synced between
		// machines, so a link this build cannot read still belongs to the install that wrote it.
		zoteroLinks: stored?.zoteroLinks ?? {},
		// Carried whole for the same reason -- but only a map: a rename spreads it, and a string would
		// spread into characters.
		vaultSends: typeof stored?.vaultSends === "object" && stored.vaultSends !== null && !Array.isArray(stored.vaultSends) ? stored.vaultSends : {},
		// Field by field rather than spread: two of its rows are dropdowns, and a value they do not offer
		// would be handed to them as it is.
		vaultSend: migrateVaultSend(stored?.vaultSend),
		tagFolderMap: stored?.tagFolderMap ?? {},
		// A copy, not the constant. `onVaultRename` writes into `data.syncIndex.rows` in place, so
		// handing a fresh install EMPTY_SYNC_INDEX itself means the next one starts with the last one's
		// rows in it. Production gets away with it -- one plugin instance per Obsidian process, and a
		// fresh install has no rows to remap -- but a shared mutable default is a hazard whether or not
		// today's call sites happen to miss it, and under a test runner they do not.
		syncIndex: stored?.syncIndex ? stampRowFolders(stored.syncIndex, stored.tagFolderMap ?? {}) : { ...EMPTY_SYNC_INDEX, rows: {} },
		ocrBackend: env.isKnownBackend(savedBackend) ? (savedBackend as OcrBackendId) : env.defaultBackend,
		llmProviders: stored?.llmProviders ?? {},
		ocrUnavailableNoticeShown: stored?.ocrUnavailableNoticeShown ?? false,
		legacyOcrLossesMarked: stored?.legacyOcrLossesMarked ?? false,
		autoSync: { ...DEFAULT_AUTO_SYNC, ...stored?.autoSync },
		lastSyncAt: stored?.lastSyncAt ?? null,
		attachmentsFolder: stored?.attachmentsFolder ?? DEFAULT_DATA.attachmentsFolder,
		// A saved `true` is honoured. It can only have been written by someone who switched the setting
		// on themselves, in a 1.1.0 beta; the feature they said yes to now draws the handwriting out of
		// the embedded PDF instead of storing a picture of it, and the setting they used to say it with
		// is on screen again to say no with.
		marginNotes: stored?.marginNotes ?? DEFAULT_DATA.marginNotes,
		frontmatter: stored?.frontmatter ?? DEFAULT_DATA.frontmatter,
		notebookBackground: stored?.notebookBackground ?? DEFAULT_DATA.notebookBackground,
		actions: stored?.actions ?? DEFAULT_DATA.actions,
		// Checked rather than carried: it is a dropdown, and a value it does not offer would be handed to it.
		dateOrder: isDateOrderChoice(stored?.dateOrder) ? stored.dateOrder : DEFAULT_DATA.dateOrder,
		// Checked whole, for the same reason: a table the editor would refuse would reach the prompt. The
		// settings replace the table on every edit and never change it in place, so the default is shared.
		// Every save writes the table out, the untouched default too: one from before the boxes gets them, once.
		signTable: isSignTable(stored?.signTable) && (stored.boxSignsAdded === true || !isDefaultWithoutBoxes(stored.signTable)) ? stored.signTable : DEFAULT_DATA.signTable,
		boxSignsAdded: true,
		actionsHeading: actionsHeading(stored?.actionsHeading),
		actionsTag: typeof stored?.actionsTag === "string" && tagRefusal(stored.actionsTag) === null ? stored.actionsTag : null,
		actionsInBooks: stored?.actionsInBooks ?? DEFAULT_DATA.actionsInBooks,
		actionsQuestionAsked: stored?.actionsQuestionAsked ?? DEFAULT_DATA.actionsQuestionAsked,
		// Spread over the default so a `data.json` written by an older version, or one a user has
		// edited by hand, is missing fields rather than being rejected.
		licence: { ...NO_LICENCE, ...stored?.licence },
		readwise: { ...DEFAULT_READWISE_SETTINGS, ...stored?.readwise },
		// Carried whole, like `zoteroLinks`: a book this build cannot read belongs to the install that
		// wrote it. Only a map, though -- recording spreads it, and a string would spread into characters.
		readwiseBooks: typeof stored?.readwiseBooks === "object" && stored.readwiseBooks !== null && !Array.isArray(stored.readwiseBooks) ? stored.readwiseBooks : {},
		...(typeof stored?.readwiseAccount === "string" && stored.readwiseAccount !== "" ? { readwiseAccount: stored.readwiseAccount } : {}),
		...(typeof stored?.readwiseAccountBefore === "string" && stored.readwiseAccountBefore !== "" ? { readwiseAccountBefore: stored.readwiseAccountBefore } : {}),
		...(stored?.readwiseAccountClash === true ? { readwiseAccountClash: true as const } : {}),
		...(stored?.readwiseRecording === true ? { readwiseRecording: true as const } : {}),
		todoist: migrateTodoist(stored?.todoist),
		todoistTasks: migrateTodoistTasks(stored?.todoistTasks),
		...(typeof stored?.notebookBackgroundDrawn === "boolean" ? { notebookBackgroundDrawn: stored.notebookBackgroundDrawn } : {}),
		...(Array.isArray(stored?.undrawnTemplates) ? { undrawnTemplates: stored.undrawnTemplates.map(String) } : {}),
		...(typeof stored?.marginNotesSynced === "boolean" ? { marginNotesSynced: stored.marginNotesSynced } : {}),
		...(typeof stored?.zoteroSwitchesSynced?.writeText === "boolean" && typeof stored.zoteroSwitchesSynced.addRender === "boolean" ? { zoteroSwitchesSynced: stored.zoteroSwitchesSynced } : {}),
		showWhatsNew: stored?.showWhatsNew ?? DEFAULT_DATA.showWhatsNew,
	};
}
