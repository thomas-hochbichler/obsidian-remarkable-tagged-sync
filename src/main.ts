import {
	normalizePath,
	Notice,
	Plugin,
	ProgressBarComponent,
	setIcon,
	setTooltip,
	type TAbstractFile,
	TFile,
	TFolder,
} from "obsidian";
import { normalizeAttachmentsFolder } from "./attachment-writer";
import { autoSpendBlocked, backgroundConsentGiven, backgroundRunBlocked } from "./auto-sync-gates";
import { confirmDialog } from "./confirm-modal";
import { isIntervalSyncDue } from "./auto-sync";
import { checkLicence, type LicenceApi, type LicenceContext } from "./licence-check";
import { createPolarLicenceApi } from "./licence-client";
import { endedUnannounced, type Entitlement, entitlementOf } from "./licence-state";
import { attestTrial, createTrialIssuer, TRIAL_PUBLIC_KEY, type TrialIssuer, vaultHashOf } from "./trial-ticket";
import type { NoteStore, OcrBackend as OcrBackendId } from "./note-builder";
import { remapRows, rowForNotePath } from "./note-rename";
import type { OcrBackend as OcrBackendAdapter } from "./ocr-backend";
import { isRegisteredOcrBackend, ocrBackendEntries, ocrBackendEntry } from "./ocr-registry";
import { type OcrTally, tallyOcr } from "./ocr-tally";
import {
	ACTIONS_ASKED_AGAIN_NOTICE,
	ACTIONS_RE_READ_TITLE,
	actionsReReadConfirmation,
	NOTE_NOT_SYNCED_NOTICE,
	NOTEBOOK_GONE_NOTICE,
	MARGIN_NOTES_OFF_NOTICE,
	reReadDigestConfirmation,
	reTranscribeConfirmation,
	reTranscribeIsUseful,
	reTranscribeNoteConfirmation,
	reTranscribeNoteNotice,
	unreadPagesSentence,
} from "./re-transcribe-prompt";
import { registerRegionProcessor } from "./region-view";
import { registerEmbeddedPdfSearch } from "./embedded-pdf-keys";
import { type AuthStore, RemarkableAuth } from "./remarkable-auth";
import { CloudTransport } from "./cloud-transport";
import {
	type Transport,
	type TransportId,
	type TransportSession,
	type TransportStatus,
	explainTransportError,
} from "./transport";
import type { ErrorContext } from "./explain-error";
import { failoverNotice, openTransportChain, type OpenedTransport, type TransportChain } from "./transport-chain";
import { allowedTransports, SSH_TRANSPORT_LABEL, SshTransport } from "./ssh-transport";
import { reachableHost } from "./ssh-pairing";
import { actionsOn, type ActionsSettings } from "./actions";
import { dateOrderFor } from "./due-dates";
import { frontmatterAllowed } from "./frontmatter";
import { notebookBackgroundOn } from "./page-background";
import type { ZoteroClient } from "./zotero-client";
import { createZoteroClientFor, zoteroSettingsStore } from "./zotero-settings";
import type { SendRoutes } from "./zotero-send";
import { registerZoteroCommands, zoteroPassFor, type ZoteroHost } from "./zotero-plugin";
import { markListed } from "./zotero-send";
import { registerVaultSendCommands } from "./vault-send-plugin";
import { noteScreenSeen } from "./vault-send-settings";
import { applySyncMarks, dropExpired, markListedSends, remapOrigins } from "./vault-sends";
import { backfillFrontmatter, cleanupFrontmatter } from "./frontmatter-pass";
import { HandOver, previousInstanceDone } from "./hand-over";
import { createReadwiseClient } from "./readwise-client";
import { deletedBookOf, readwiseBookUrl } from "./readwise-links";
import {
	pushBookAgain,
	pushToReadwise,
	type ReadwiseLastCheck,
	readwiseNotice,
	readwiseRecorderFor,
	readwiseRecordingOn,
	startReadwiseRecording,
	tokenFingerprint,
} from "./readwise-push";
import { linkedDocumentIds } from "./zotero-links";
import { type ActionsReRead, invalidateRows, isStaleFrontmatter, markLegacyOcrLosses, planActionsReRead, reTranscribeAll, reTranscribeNote, runSync, settleMarginNotesChoice, settleNotebookBackground, settleZoteroSwitches, type SyncDeps, type SyncIndex, type SyncProgress } from "./sync-engine";
import type { TextLayerTally } from "./text-layer";
import { type Scheduler, windowScheduler } from "./scheduler";
import { type SettingsGroup, TaggedSyncSettingTab } from "./settings-tab";
import { outcomeStatus, progressStatus, type StatusRequest, statusView, type SyncStatusState } from "./status-model";
import {
	backendWarningNotices,
	LONG_NOTICE_MS,
	outcomeNotice,
	partialOutcomeNotices,
	vaultSendNoticeTexts,
	type PartialOutcome,
	modelNotReadyNotice,
	platformGapNotice,
} from "./sync-notices";
import { NOTHING_SYNCED_NOTICE, type Preflight, preflightRun, reTranscribableUnits, type RunConditions } from "./sync-guards";
import {
	defaultOcrBackend,
	hasAlternativeBackends,
	isGated,
	type OcrFallback,
	planGatedFallback,
	planUnconfiguredFallback,
} from "./ocr-resolution";
import { TagRouter } from "./tag-router";
import { DEFAULT_DATA, migrateSettings, type TaggedSyncData } from "./settings-store";
import { createTodoistClient } from "./todoist-client";
import { TodoistConnection } from "./todoist-connection";
import { createAttachmentStore, createExchangeVault, createNoteStore, resolveFolderCasing, resolveTagMapCasing } from "./vault-stores";
import { UnavailableOcrBackend, visionRunStats } from "./vision-ocr-backend";
import { visionBackend } from "./vision-register";
import { visionPlatformSupported } from "./vision-ocr-runtime";
import { dueTab, type ReleaseMoment, WHATS_NEW_RELEASE } from "./whats-new";
import { openReleaseTab, refreshWhatsNew, RELEASE_VIEW_TYPES, WelcomeView, WhatsNewView } from "./whats-new-view";

/** How long after `onload` to fire the on-launch auto-sync — a few seconds so auth/network are ready and startup isn't janked (auto-sync spec §Triggers). */
const AUTO_SYNC_LAUNCH_DELAY_MS = 4_000;

/**
 * Where this computer remembers the last release it showed: Obsidian's per-vault `localStorage`, not
 * `data.json`. An older version syncing the same file drops a key it does not know, and two computers
 * writing it in turn would open the tab again and again. Obsidian prefixes the vault, not the plugin.
 */
const SEEN_RELEASE_KEY = "remarkable-tagged-sync:whats-new-seen";

export default class TaggedSyncPlugin extends Plugin {
	data: TaggedSyncData = DEFAULT_DATA;
	auth!: RemarkableAuth;
	// The concrete classes rather than `Transport`: both are also a `SendTransport`, and that is the
	// only thing in the plugin allowed to put a file on the tablet. Widening them to the interface
	// here would mean casting it back at the one call site that is allowed to use it.
	private cloudTransport!: CloudTransport;
	private sshTransport!: SshTransport;
	readonly licenceApi: LicenceApi = createPolarLicenceApi();
	/** Where "Start free trial" gets its signed start date. Replaced in tests, with the key below. */
	readonly trialIssuer: TrialIssuer = createTrialIssuer();
	readonly trialPublicKey: JsonWebKey = TRIAL_PUBLIC_KEY;
	/** What the launch delay and the interval backstop run on. Replaced in tests; see `./scheduler`. */
	scheduler: Scheduler = windowScheduler;

	/**
	 * Now, as a sync writes it. The same clock the interval is measured on, deliberately: `lastSyncAt`
	 * is the value `isIntervalSyncDue` counts from, so two clocks here would let the backstop answer a
	 * question about a moment that never existed.
	 */
	private nowIso(): string {
		return new Date(this.scheduler.now()).toISOString();
	}
	private statusBar!: HTMLElement;
	/**
	 * The status bar's parts are held, not rebuilt per update: recreating the icon on every
	 * progress tick would restart the busy spin from zero, so it would jerk instead of turn.
	 */
	private statusIcon!: HTMLElement;
	/** The sentence, never cut short. */
	private statusText!: HTMLElement;
	/** A document's name, capped in width -- the tooltip carries it in full. */
	private statusName!: HTMLElement;
	private statusBarWrapper!: HTMLElement;
	private statusProgress!: ProgressBarComponent;
	/** The last fraction shown, so a pending stop can freeze the bar where it stands. */
	private lastBar: number | null = null;
	private statusState: SyncStatusState | null = null;
	private syncing = false;
	/**
	 * Set by `requestStop()`, polled by the engine at unit boundaries. Reset at the start of every run
	 * as well as in its `finally`: a stop confirmed just as the run ends must not carry over and kill
	 * the next one before it has done anything.
	 */
	private stopRequested = false;
	/** Whether this instance is unloaded, and what it may still write then. */
	private readonly handOver = new HandOver(this.app);
	/** True from the moment `askActionsReRead` counts the pages its question would name until it is answered and done. */
	private askingActionsQuestion = false;
	/**
	 * Raw text of the last failure, for "Copy diagnostics". Held in memory rather than persisted: it
	 * is wanted right after something went wrong, and a reverse-engineered API's raw error is often
	 * the whole diagnosis -- but it is not state the plugin should carry around in `data.json`.
	 */
	lastSyncError: string | null = null;
	/**
	 * How much of the last sync's transcription the per-page store answered (issue #117), for "Copy
	 * diagnostics". Session state like `lastSyncError`, not persisted: it describes a run, and a figure
	 * from a run three weeks ago would be read as this one's.
	 */
	lastPageTranscriptions: { reused: number; total: number } | null = null;
	/** How the last sync's text layer went (searchable-pdf spec §2.7), for "Copy diagnostics". Session state, as above. */
	lastTextLayer: TextLayerTally | null = null;
	/**
	 * What the last sync or re-transcribe sent to its OCR backend and got back, for "Copy diagnostics".
	 * Session state for the same reason as the two above. Replaced when a run first sends an image, so
	 * a run that fails halfway still reports what it had sent by then, and one that sends nothing -- a
	 * cancelled dialog, a sync with nothing changed -- leaves the last one's figures to be copied.
	 */
	lastOcrTally: OcrTally | null = null;
	/**
	 * What readwise.io last answered -- the settings line's probe or the push after a sync -- for the
	 * Readwise entry on the settings root (settings-redesign spec §5). Session state: a token refused a
	 * week ago says nothing about the one in the Keychain now, and choosing another token forgets it.
	 */
	readwiseLastCheck: ReadwiseLastCheck = null;
	/** The tasks under Actions in Todoist, and what the settings show of them. Set in `onload`, before the settings tab asks. */
	todoist!: TodoistConnection;
	private autoSyncLaunchTimer: number | null = null;
	private autoSyncIntervalTimer: number | null = null;
	private settingTab!: TaggedSyncSettingTab;
	/** Whether `data.json` held anything when this instance loaded, before it saved a word itself (`dueTab`). */
	private hadData = false;

	/**
	 * What Pro is unlocked for right now. Read from the stored fields only -- asking this never
	 * causes a network call, which is what keeps the promise that a free user never talks to Polar.
	 */
	entitlement(): Entitlement {
		return entitlementOf(this.data.licence, new Date());
	}

	/**
	 * This vault as taggedsync.com knows it: a 12-hex hash of Obsidian's per-vault id, or null where
	 * there is none. `appId` is not in the typings; it is the key of the vault's entry in Obsidian's
	 * own vault list, which is why it changes when a vault is removed and added back.
	 */
	async vaultHash(): Promise<string | null> {
		const appId = (this.app as unknown as { appId?: unknown }).appId;
		return typeof appId === "string" && appId !== "" ? vaultHashOf(appId) : null;
	}

	/**
	 * This vault's Zotero client, or `null` when there is none to have.
	 *
	 * Asked fresh each time rather than built once at load: both of the things it depends on -- the
	 * settings and the entitlement -- change while Obsidian is running, and a client cached across a
	 * pasted API key or a lapsed licence would be the wrong one in both directions. It builds nothing
	 * but two small objects; the connections open no socket until somebody asks them something.
	 */
	zoteroClient(): ZoteroClient | null {
		return createZoteroClientFor(zoteroSettingsStore(this.data, () => this.saveData(this.data)), this.entitlement());
	}

	/**
	 * What `zotero-plugin.ts` reaches for. Wiring only: every decision it makes is over there, where a
	 * test can drive it without a Plugin.
	 */
	private zoteroHost(): ZoteroHost {
		return {
			app: this.app,
			data: this.data,
			entitlement: () => this.entitlement(),
			zoteroClient: () => this.zoteroClient(),
			save: () => this.saveData(this.data),
			now: () => new Date(this.scheduler.now()),
			sendRoutes: () => this.sendRoutes(),
			report: (state, message) => this.setStatus(state, message),
			addCommand: (command) => this.addCommand(command),
			registerEvent: (ref) => this.registerEvent(ref),
		};
	}

	/**
	 * Which routes a send may take right now (§2.4).
	 *
	 * The cloud is never gated and the tablet is Pro, asked through `allowedTransports` rather than
	 * through a second copy of that rule. SSH is also off unless the user switched it on, because that
	 * route restarts the tablet's reading app -- see `ZoteroSettings.sendOverSsh`.
	 */
	private sendRoutes(): SendRoutes {
		const sshAllowed = this.data.zotero.sendOverSsh && allowedTransports(this.entitlement()).includes("ssh") && this.sshTransport.status().connected;
		return {
			cloud: this.cloudTransport.status().connected ? this.cloudTransport : null,
			ssh: sshAllowed ? this.sshTransport : null,
		};
	}

	/**
	 * Re-reads the licence from Polar if one is due, and returns what the answer entitles the user to.
	 *
	 * Called on the path of a gated feature and nowhere else. `checkLicence` itself decides whether a
	 * call is needed, so this is cheap to ask and silent for a free user.
	 */
	async refreshLicence(silent = false): Promise<Entitlement> {
		const result = await checkLicence(this.data.licence, this.licenceApi, this.licenceContext());
		let state = result.state;
		// A background run must never interrupt with a popup (auto-sync spec §Failure), and the
		// ended-licence notice is shown once ever -- so spending it on a run nobody is watching would
		// mean nobody ever sees it. Holding the flag back keeps the lock immediate and the sentence
		// for the next time the user is actually there.
		if (silent && result.notice !== null) state = { ...state, endedNoticeShown: false };
		if (result.changed) {
			this.data.licence = state;
			await this.saveData(this.data);
		}
		if (!silent && result.notice !== null) this.say(result.notice);
		return result.entitlement;
	}

	/**
	 * Re-checks the licence before a run, but only when the selected backend is one that needs it.
	 * A user on Apple Vision or a local server causes no call, whatever they own.
	 */
	private async refreshLicenceIfGated(silent: boolean): Promise<void> {
		if (this.backendRequiresLicence()) await this.refreshLicence(silent);
	}

	private backendRequiresLicence(): boolean {
		return ocrBackendEntry(this.data.ocrBackend)?.requiresLicence === true;
	}

	/** The cloud's own connection state, which the settings tab shows whichever source is selected. */
	cloudTransportStatus(): TransportStatus {
		return this.cloudTransport.status();
	}

	/** One sentence for a failure, worded by whichever source it came from. */
	transportError(error: unknown, context: ErrorContext): string {
		return explainTransportError(this.transport(), error, context);
	}

	/** Both transports, by id. Built once in `onload`; which one runs is decided per call below. */
	private transportById(id: TransportId): Transport {
		return id === "ssh" ? this.sshTransport : this.cloudTransport;
	}

	/**
	 * Where this vault reads its notes from, after the licence has had its say.
	 *
	 * A lapsed licence falls back to the cloud with a message rather than refusing the run -- the same
	 * choice `resolveOcrBackend` makes for a gated backend, and for the same reason: a buyer whose card
	 * expired mid-notebook can act on a sentence, not on a sync that stopped working.
	 */
	private resolveTransport(): { transport: Transport; downgraded: boolean } {
		const chosen = this.data.primaryTransport;
		if (allowedTransports(this.entitlement()).includes(chosen)) {
			return { transport: this.transportById(chosen), downgraded: false };
		}
		return { transport: this.cloudTransport, downgraded: true };
	}

	/**
	 * Silent, because it is asked constantly -- every settings row, every pre-flight, every background
	 * tick. Saying the downgrade here meant a lapsed user got it twice per settings render and twice
	 * per auto-sync tick, which breaks the rule that a background run never interrupts. Whoever is
	 * *starting* something a person asked for announces it instead; see {@link openSource}.
	 */
	transport(): Transport {
		return this.resolveTransport().transport;
	}

	/**
	 * Opens whichever source answers, and says anything the user is owed about how that went.
	 *
	 * Every long job goes through here -- a sync, a re-transcribe, a tag scan -- so the failover a
	 * vault configured applies to all of them rather than only to the one it was written for.
	 *
	 * `announce` is false for background runs: they must never raise a notice (auto-sync spec
	 * §Failure), and a failover they took silently is still the right outcome.
	 */
	async openSource(announce = true): Promise<OpenedTransport> {
		// Every run that writes notes opens its source before it reads one, and an exchange with Todoist writes
		// notes too. None starts while a run holds the lock, so one still under way is all there is to wait for.
		await this.todoist.settled();
		if (announce && this.resolveTransport().downgraded) {
			this.say(`Syncing from ${SSH_TRANSPORT_LABEL} needs Tagged Sync Pro — using the reMarkable cloud.`);
		}
		const opened = await openTransportChain(this.transportChain());
		if (announce && opened.failedOverFrom !== null) {
			this.say(failoverNotice(opened.failedOverFrom, opened.transport));
		}
		return opened;
	}

	/** The primary, and what to try when it does not answer (SSH transport spec §7). */
	private transportChain(): TransportChain {
		const primary = this.transport();
		const configured = this.data.fallbackTransport;
		// Gated the same way as the primary, so a lapsed licence cannot smuggle the Pro transport back
		// in through the fallback slot -- and silently, because the primary already said it once.
		const usable =
			configured !== null && configured !== primary.id && allowedTransports(this.entitlement()).includes(configured);
		return { primary, fallback: usable ? this.transportById(configured) : null };
	}

	/** What {@link preflightRun} judges, read off the plugin at the moment it is asked. */
	private runConditions(): RunConditions {
		const status = this.transport().status();
		return {
			connected: status.connected,
			connectNotice: status.connectNotice,
			running: this.syncing,
			backendRequiresLicence: this.backendRequiresLicence(),
			licenceNoticeDue: endedUnannounced(this.data.licence, new Date()),
		};
	}

	/** The vault's name labels the activation, so the buyer recognises the row in Polar's own list. */
	licenceContext(): LicenceContext {
		// `off` is the platform default wherever Apple Vision cannot run, and it is not something to
		// name as a fallback -- there, honestly, nothing transcribes.
		const fallback = defaultOcrBackend(visionPlatformSupported());
		return {
			label: this.app.vault.getName(),
			now: new Date(),
			fallbackBackend: fallback === "off" ? null : (ocrBackendEntry(fallback)?.label ?? null),
		};
	}

	async onload() {
		this.statusBar = this.addStatusBarItem();
		this.statusBar.addClass("tagged-sync-status");
		this.statusIcon = this.statusBar.createSpan({ cls: "tagged-sync-status-icon" });
		// Obsidian's own component rather than a bare `<progress>`: that one paints in the *operating
		// system's* accent colour, which is the one colour on screen no theme can reach.
		this.statusBarWrapper = this.statusBar.createSpan({ cls: "tagged-sync-status-bar" });
		this.statusProgress = new ProgressBarComponent(this.statusBarWrapper);
		this.statusText = this.statusBar.createSpan();
		this.statusName = this.statusBar.createSpan({ cls: "tagged-sync-status-name" });
		// The whole item, not just the icon: a status bar item is already a small target, and the text
		// beside the spinner is the part that says a run is happening. Whether it does anything is
		// decided at click time -- `mod-clickable` and the tooltip come and go with the busy state.
		this.registerDomEvent(this.statusBar, "click", () => void this.confirmStop());
		this.statusBar.hide();
		await previousInstanceDone(this.app, this.scheduler);
		const saved: unknown = await this.loadData();
		this.hadData = saved !== null && saved !== undefined;
		this.data = migrateSettings(saved, {
			isKnownBackend: isRegisteredOcrBackend,
			defaultBackend: defaultOcrBackend(visionPlatformSupported()),
		});
		// A trial `data.json` claims but taggedsync.com never signed for this vault is no trial. Once,
		// here: the gates read memory, and memory is what a hand-edited file cannot reach.
		const attested = await attestTrial(this.data.licence, await this.vaultHash(), this.trialPublicKey);
		if (attested !== this.data.licence) {
			this.data.licence = attested;
			await this.saveData(this.data);
		}
		// Turned off again during one of the waits above: nothing below may be set up any more, as its
		// cleanups have run already. Nothing below waits.
		if (this.handOver.unloaded) return;

		const store: AuthStore = {
			getDeviceToken: () => this.data.deviceToken,
			setDeviceToken: async (token) => {
				this.data.deviceToken = token;
				await this.saveData(this.data);
			},
		};
		this.auth = new RemarkableAuth(store);
		this.cloudTransport = new CloudTransport(this.auth);
		this.sshTransport = new SshTransport({
			settings: () => this.data.ssh,
			hashes: () => this.data.sshHashes,
			saveHashes: async (hashes) => {
				this.data.sshHashes = hashes;
				await this.saveData(this.data);
			},
			// Only while a run is on screen. The first pairing reads the whole library, which takes long
			// enough that "starting…" would read as a plugin that has stopped responding.
			report: (message) => this.setStatus("busy", message),
		});

		this.todoist = new TodoistConnection({
			data: this.data,
			scheduler: this.scheduler,
			vault: createExchangeVault(this.app.vault, () => !this.handOver.unloaded),
			entitlement: () => this.entitlement(),
			token: () => this.secret(this.data.todoist.tokenSecret),
			client: (token) => createTodoistClient(token),
			save: () => this.saveData(this.data),
			busy: () => this.syncing,
			unloaded: () => this.handOver.unloaded,
			ask: (title, body, confirm, cancelText) => confirmDialog(this.app, title, body, confirm, { cancelText, highlightCancel: true }),
		});
		this.settingTab = new TaggedSyncSettingTab(this.app, this);
		this.addSettingTab(this.settingTab);
		this.registerView(RELEASE_VIEW_TYPES["whats-new"], (leaf) => new WhatsNewView(leaf, this));
		this.registerView(RELEASE_VIEW_TYPES.welcome, (leaf) => new WelcomeView(leaf, this));
		// Registered whatever the setting says: it governs whether a sync *writes* margin notes, while a
		// note that already carries one has to keep working after the setting is switched off again.
		registerRegionProcessor(this);
		// Any PDF embedded in a note, not only renders: Obsidian sends Cmd+F to the note's search there.
		registerEmbeddedPdfSearch(this);
		this.addCommand({
			id: "sync-now",
			name: "Sync now",
			callback: () => this.syncNow(),
		});
		this.addCommand({
			id: "stop-sync",
			name: "Stop sync",
			// Hidden unless something is running, like `re-transcribe-all` below. No confirmation: a
			// command the user went looking for and named "Stop sync" *is* the intent. The status-bar
			// click asks first because a click there could be a slip.
			checkCallback: (checking) => {
				if (!this.isSyncing()) return false;
				if (!checking) this.requestStop();
				return true;
			},
		});
		this.addCommand({
			id: "re-transcribe-note",
			name: "Re-transcribe this note",
			// Two decisions only, because `checkCallback` is synchronous and runs on every keystroke in
			// the palette: the backend, exactly as `re-transcribe-all` asks it, and whether there is a
			// Markdown file on screen at all. **No index lookup here** -- that would be a scan per
			// keystroke, and it would put the decision in two places that can drift apart.
			//
			// So this command is visible on every Markdown file, including notes the plugin has never
			// touched, and it says no at run time instead (spec §2.2). Configuration hides a command;
			// the file on screen earns a sentence, because a command that is merely missing teaches
			// nobody anything -- a user cannot tell a typo from a broken plugin from an unsynced note.
			// The one exception is having no file open at all: "this note" then has no referent.
			checkCallback: (checking) => {
				const backend = this.resolveOcrBackend(true);
				if (!reTranscribeIsUseful(backend, ocrBackendEntry(backend.id))) return false;
				const file = this.app.workspace.getActiveFile();
				if (file === null || file.extension !== "md") return false;
				if (!checking) void this.reTranscribeNote(file);
				return true;
			},
		});
		this.addCommand({
			id: "re-transcribe-all",
			name: "Re-transcribe all synced notes",
			// Pointless without a backend that produces text (Off, or Vision on Windows/Linux):
			// hidden from the palette rather than failing at run time.
			checkCallback: (checking) => {
				// Silent: this runs on every keystroke in the palette, and a backend that falls back
				// announces the fallback.
				const backend = this.resolveOcrBackend(true);
				if (!reTranscribeIsUseful(backend, ocrBackendEntry(backend.id))) return false;
				if (!checking) void this.reTranscribeAll();
				return true;
			},
		});

		// Send and *Link to Zotero item…* are the free half of Zotero (spec §5), so every vault gets them.
		// The Pro half -- the desktop-app connection and write-back -- is refused in place where it
		// runs, not here.
		registerZoteroCommands(this.zoteroHost());
		// Free as well (send spec §1): a note or a PDF from the vault onto the tablet.
		registerVaultSendCommands(this.zoteroHost());

		// Free: it only opens a book, and a lapsed licence must not take the way there from someone's library.
		this.addCommand({
			id: "open-in-readwise",
			name: "Open in Readwise",
			// One pass over the index per palette keystroke, unlike *Re-transcribe this note*: a note never
			// pushed has nothing to open, and a command that says so at run time would only be noise.
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				const url = file === null ? null : readwiseBookUrl(this.data.syncIndex.rows, this.data.readwiseBooks, file.path);
				if (url === null) return false;
				if (!checking) window.open(url);
				return true;
			},
		});
		this.addCommand({
			id: "push-to-readwise-again",
			name: "Push to Readwise again",
			// Only while recording is on: off, the note would be read again for nothing, and switching on
			// backfills it anyway (spec §5).
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				const docId = file === null || !readwiseRecordingOn(this.data.readwise, this.entitlement()) ? null : deletedBookOf(this.data.syncIndex.rows, this.data.readwiseBooks, file.path);
				if (docId === null) return false;
				if (!checking) void this.pushBookAgain(docId);
				return true;
			},
		});

		this.addCommand({
			id: "show-whats-new",
			name: "Show what's new",
			callback: () => openReleaseTab(this.app, "whats-new"),
		});

		// Keep data.json note paths accurate across user renames/moves (invisible-sync-state 01).
		this.registerEvent(this.app.vault.on("rename", (file, oldPath) => this.onVaultRename(file, oldPath)));
		this.registerEvent(this.app.vault.on("modify", (file) => this.todoist.noteChanged(file.path)));

		// On-launch auto-sync (spec §Triggers): wait for the workspace to finish loading, then a few
		// seconds more so auth/network are ready.
		this.app.workspace.onLayoutReady(() => {
			this.autoSyncLaunchTimer = this.scheduler.setTimeout(() => {
				void this.triggerAutoSync();
			}, AUTO_SYNC_LAUNCH_DELAY_MS);
			this.openDueTab("start");
			this.todoist.start();
		});
		this.rearmAutoSyncInterval();
	}

	/** Obsidian calls this once `onload` is done, when the user switched the plugin on or updated it. */
	onUserEnable(): void {
		this.openDueTab("enable");
	}

	/** Opens the *What's new* or the welcome tab if it is due (`dueTab`), once per release and vault. */
	private openDueTab(at: ReleaseMoment["at"]): void {
		if (this.handOver.unloaded) return;
		const seen: unknown = this.app.loadLocalStorage(SEEN_RELEASE_KEY);
		const tab = dueTab({ at, seen: typeof seen === "string" ? seen : null, hadData: this.hadData });
		if (tab === null) return;
		// Before the tab, and with the setting off too: a tab that fails to open must not try again at every
		// start, and old news must not turn up when the setting is switched on.
		this.app.saveLocalStorage(SEEN_RELEASE_KEY, WHATS_NEW_RELEASE);
		if (tab === "whats-new" && !this.data.showWhatsNew) return;
		openReleaseTab(this.app, tab).catch((error: unknown) => {
			console.error(`Tagged Sync: could not open the ${tab} tab`, error);
		});
	}

	/** Opens this plugin's settings at one of their groups. `app.setting` is not in the typings. */
	openSettings(group: SettingsGroup): void {
		const { setting } = this.app as unknown as { setting: { open(): void; openTabById(id: string): void } };
		setting.open();
		setting.openTabById(this.manifest.id);
		this.settingTab.scrollToGroup(group);
	}

	/** The Actions switch, turned on from the *What's new* tab: as in the settings, the re-read question follows. */
	async turnOnActions(): Promise<void> {
		this.data.actions = true;
		await this.saveData(this.data);
		this.offerActionsReRead();
	}

	/** *Notebook background*, turned on from the *What's new* tab: as in the settings, a sync that draws the PDFs follows. */
	async turnOnNotebookBackground(): Promise<void> {
		await this.settingTab.setControlValue("notebookBackground", true);
	}

	onunload() {
		if (this.autoSyncLaunchTimer !== null) this.scheduler.clearTimeout(this.autoSyncLaunchTimer);
		if (this.autoSyncIntervalTimer !== null) this.scheduler.clearInterval(this.autoSyncIntervalTimer);
		// Not there yet when the plugin is turned off while it still loads.
		this.todoist?.stop();
		// Backends holding something Obsidian does not tear down with the plugin get to let go of it.
		// One does: the local model's download runs on promises and a `window` interval, and a reload
		// mid-download used to leave both running with no way to reach them.
		for (const entry of ocrBackendEntries()) entry.onPluginUnload?.();
		this.handOver.unload();
	}

	/** Nothing once unloaded, except for a note still being finished: `data.json` is the next instance's then (see `HandOver`). */
	async saveData(data: unknown): Promise<void> {
		if (!this.handOver.mayWrite()) return;
		await super.saveData(data);
		refreshWhatsNew(this.app);
	}

	/** Saves a run's index: from here on every note written so far has its row in `data.json`. */
	private async saveIndex(index: SyncIndex): Promise<void> {
		this.data.syncIndex = index;
		await this.saveData(this.data);
		this.handOver.rowsSaved();
	}

	/** Gives back the lock {@link claimRun} took. */
	private releaseRun(): void {
		this.syncing = false;
		this.handOver.rowsSaved();
	}

	/** A notice, unless the plugin is unloaded: a run that ends late has nobody to report to. */
	private say(message: string, timeout?: number): void {
		if (!this.handOver.unloaded) new Notice(message, timeout);
	}

	/** Polled by the engine at its unit boundaries. */
	private shouldStop(): boolean {
		return this.stopRequested || this.handOver.unloaded;
	}

	/** The vault's notes, as every run writes them. */
	private noteStore(): NoteStore {
		return this.handOver.guard(createNoteStore(this.app));
	}

	/** *Push to Readwise again* (ticket 22): starts a sync that records the document anew and pushes it as a new book. */
	private async pushBookAgain(docId: string): Promise<void> {
		// A run writes the index and the state back when it ends, over this change (spec §4.1).
		if (this.isSyncing()) {
			this.say("Wait for the sync to finish, then push to Readwise again.");
			return;
		}
		pushBookAgain(this.data, docId);
		// Saved before the sync: if the run cannot start or fails, the next one still pushes the book.
		await this.saveData(this.data);
		// Recording the document again needs its pages, so the push comes with a whole sync, not alone.
		await this.syncNow();
	}

	/**
	 * Keeps `data.json` note paths accurate when the user renames or moves a synced note (or a folder
	 * containing one) -- the note has no frontmatter to re-find it by, so without this its row would
	 * strand and the next sync would duplicate it. The rows are left alone during a sync: a sync moves
	 * notes itself and replaces the whole index when it finishes, so reacting mid-run would only
	 * persist a transient state the sync immediately overwrites.
	 *
	 * The origins of sent documents follow the rename always, during a sync too (send spec §12 F3).
	 * The sync never replaces that record with a copy of its own; it hands back marks applied to the
	 * live map, so what is written here survives the sync's save.
	 */
	private async onVaultRename(file: TAbstractFile, oldPath: string): Promise<void> {
		const kind = file instanceof TFolder ? "folder" : file instanceof TFile ? "file" : null;
		if (kind === null) return;
		const renamed = { kind, from: oldPath, to: file.path } as const;
		const sends = remapOrigins(this.data.vaultSends, renamed);
		if (sends !== null) this.data.vaultSends = sends;
		const rows = this.syncing ? null : remapRows(this.data.syncIndex.rows, renamed);
		if (rows !== null) this.data.syncIndex.rows = rows;
		if (sends !== null || rows !== null) await this.saveData(this.data);
	}

	/**
	 * Selects the OCR backend for a run (multi-provider spec §6). The registry owns every backend's
	 * own rules; this only handles the case a backend cannot decide for itself — an entry that returns
	 * `null` is configured too incompletely to run and wants the free-local fallback below.
	 */
	private resolveOcrBackend(silent = false): OcrBackendAdapter {
		const id = this.data.ocrBackend;
		const entry = ocrBackendEntry(id);
		// A backend that is selected but not in this build (settings carried over from another build)
		// transcribes nothing rather than falling back to something the user did not choose.
		if (!entry) return new UnavailableOcrBackend(id);
		// Present in the bundle but not permitted. It falls back like an unconfigured backend rather
		// than disappearing from the dropdown: a backend that vanishes teaches nobody that Pro exists,
		// and a silent stop reads as a broken plugin instead of an ended licence.
		if (isGated(entry, this.entitlement().tier)) {
			const label = entry.label;
			return this.applyOcrFallback(planGatedFallback({ label, visionAvailable: visionPlatformSupported(), silent }), id);
		}
		// `??=` rather than `??`: a backend that writes through its blob during a run -- the local
		// model records each page's duration there -- needs the live object, not a throwaway copy, or
		// the measurement is lost the moment the sync ends.
		const adapter = entry.create((this.data.llmProviders[id] ??= {}), { silent });
		if (adapter) return adapter;
		const label = entry.label;
		return this.applyOcrFallback(planUnconfiguredFallback({ label, visionAvailable: visionPlatformSupported(), silent }), id);
	}

	/** The adapter a run hands its transcription to, counted for "Copy diagnostics" -- see `tallyOcr`. */
	private countedOcr(backend: OcrBackendAdapter): OcrBackendAdapter {
		return tallyOcr(backend, (tally) => {
			this.lastOcrTally = tally;
			// Vision's own figures describe the same run, so they start over with the tally. Not on the
			// adapter: Vision's is one object for the whole session.
			visionRunStats.revision = null;
			visionRunStats.unreadableInkRegions = 0;
		});
	}

	/** Wiring only: raise what the plan says to say, build what it says to use. */
	private applyOcrFallback(plan: OcrFallback, id: OcrBackendId): OcrBackendAdapter {
		if (plan.notice !== null) this.say(plan.notice);
		return plan.use === "vision" ? visionBackend() : new UnavailableOcrBackend(id);
	}

	/** Wiring only: `status-model.ts` decides what the item says, this puts it on screen. */
	private setStatus(state: SyncStatusState, text: string, options: Omit<StatusRequest, "state" | "text"> = {}): void {
		this.applyStatus({ state, text, ...options });
	}

	private applyStatus(request: StatusRequest): void {
		const view = statusView(request, this.stopRequested);
		// Only the text moves while a state lasts -- the icon is left alone so `is-busy` keeps spinning
		// it across progress ticks, including the long silent ones (OCR, re-transcribe).
		if (view.state !== this.statusState) {
			this.statusIcon.empty();
			setIcon(this.statusIcon, view.icon);
			this.statusBar.toggleClass("is-busy", view.spinning);
			this.statusState = view.state;
		}
		// Outside that guard on purpose: this follows `stopRequested` too, which flips without a state
		// change. Cheap enough to redo every tick -- a class and an attribute, not a rebuilt icon.
		this.statusBar.toggleClass("mod-clickable", view.stoppable);
		setTooltip(this.statusBar, view.tooltip);

		this.lastBar = view.bar;
		if (view.bar === null) this.statusBarWrapper.hide();
		else {
			this.statusProgress.setValue(view.bar);
			this.statusBarWrapper.show();
		}
		// Both parts are hidden when empty: the item is a flex row with a gap, so an empty span would
		// still push its neighbours apart.
		this.statusText.setText(view.text);
		this.statusText.toggle(view.text !== "");
		this.statusName.setText(view.document);
		this.statusName.toggle(view.document !== "");
		this.statusBar.show();
	}

	private showProgress(progress: SyncProgress): void {
		this.applyStatus(progressStatus(progress, this.stopRequested, this.lastBar));
	}

	/**
	 * The status-bar click. Silent when there is nothing to stop: the item stays visible after a run
	 * ends, showing its outcome, and clicking that should do nothing rather than explain itself. Also
	 * silent on a second click, since the first stop is already pending.
	 */
	private async confirmStop(): Promise<void> {
		if (!this.isSyncing() || this.stopRequested) return;
		const confirmed = await confirmDialog(
			this.app,
			"Stop sync",
			// The delay is stated because it is the one thing that would otherwise read as a broken
			// button: the user clicks Stop and the spinner keeps turning, possibly for minutes on a
			// large notebook with the local model.
			"Stop the run that is in progress? The note being transcribed right now is finished first, so this can take a moment. Everything already written is kept, and the next sync carries on from there.",
			"Stop",
		);
		// The run may well have ended while the dialog sat open; requestStop() ignores that.
		if (confirmed) this.requestStop();
	}

	async syncNow(): Promise<void> {
		// A re-transcribe asks for a sync after itself, and may end after the plugin was turned off.
		if (this.handOver.unloaded) return;
		const claim = this.claimRun();
		if (!claim.start) {
			this.say(claim.notice);
			return;
		}
		let completed = false;
		try {
			if (claim.refreshLicence) await this.refreshLicence(false);
			completed = await this.runSyncNow(this.resolveOcrBackend(), false);
		} finally {
			this.releaseRun();
		}
		// The reader may have learnt to keep signs since Actions was switched on: a model downloaded, a key
		// entered, another backend chosen. The question comes now, with the user there to answer it.
		if (completed) this.offerActionsReRead(true);
	}

	/**
	 * The sync run shared by the manual `Sync now` command and background auto-sync. Both hold the
	 * `syncing` guard, persist the index + `lastSyncAt`, and reflect state in the status bar. The
	 * `auto` flag flips the notice behaviour (auto-sync spec §Notifications): a background run is
	 * ambient — no "syncing…"/"up to date" popups, and it stays silent on failure (status bar only).
	 * It still announces *new* notes, the one thing worth interrupting for. Caller has already checked
	 * `isConnected` and (for auto) the money gate; `backend` is passed pre-resolved so it is resolved
	 * exactly once per run.
	 */
	/**
	 * Asks the run in flight to stop at its next unit boundary. A no-op when nothing is running, which
	 * is the other half of the guard on `stopRequested`: the stop dialog can be confirmed after the run
	 * it was opened for has already finished.
	 *
	 * The stop is not immediate — the unit currently being rendered and transcribed always finishes, so
	 * on a slow backend the status bar can keep turning for a while after this returns.
	 */
	requestStop(): void {
		if (!this.syncing) return;
		this.stopRequested = true;
		// Said now rather than at the next progress tick, which can be a whole unit away: a click that
		// changes nothing visible reads as a click that did not register.
		this.setStatus("busy", "Tagged Sync: stopping…");
	}

	/** Whether a long-running job is in flight, and so whether there is anything to stop. */
	isSyncing(): boolean {
		return this.syncing;
	}

	/**
	 * Asks {@link preflightRun} whether a long job may start and, if it may, takes the
	 * one-run-at-a-time lock -- in one synchronous step, which is the whole of it. `syncing` used to
	 * be *read* in the pre-flight and *set* several awaits later, inside `runSyncNow`; two presses of
	 * Sync now in the same tick both got through the read before either did the write, and then both
	 * wrote the one sync index.
	 *
	 * Whoever claims it releases it. `runSyncNow` does neither -- it is called with the lock held.
	 */
	private claimRun(): Preflight {
		const preflight = preflightRun(this.runConditions());
		if (preflight.start) this.syncing = true;
		return preflight;
	}

	/** Runs a sync; true when it ran to its end. The caller holds the run lock and releases it; see {@link claimRun}. */
	private async runSyncNow(backend: OcrBackendAdapter, auto: boolean): Promise<boolean> {
		let completed = false;
		this.stopRequested = false;
		if (!auto) this.say("Syncing…");
		this.setStatus("busy", "Tagged Sync: starting…");
		// Named before the run so the `catch` can word a failure in the primary's terms even when
		// opening never got far enough to say which source it would have been.
		let transport = this.transportChain().primary;
		let session: TransportSession | null = null;
		// Asked once and reused below: the run and the key-set pass that follows it have to agree on
		// whether the feature is on, and re-asking a licence gate mid-run could answer differently.
		const frontmatterOn = this.data.frontmatter && frontmatterAllowed(this.entitlement());
		try {
			// Before opening the source, so a tablet that cannot be reached does not put it off: it reads
			// the vault only. Saved at once, so a failed run does not read every note again next time.
			if (!this.data.legacyOcrLossesMarked) {
				this.data.syncIndex = await markLegacyOcrLosses(this.data.syncIndex, createNoteStore(this.app), this.nowIso(), backend);
				this.data.legacyOcrLossesMarked = true;
				await this.saveData(this.data);
			}
			// Readwise's backfill, before opening the source for the same reason (Readwise spec §5).
			if (startReadwiseRecording(this.data, readwiseRecordingOn(this.data.readwise, this.entitlement()))) await this.saveData(this.data);
			// The switches, for the same reason: all settled before any is saved, one save between them.
			const marginNotesMoved = settleMarginNotesChoice(this.data);
			const zoteroSwitchesMoved = settleZoteroSwitches(this.data, linkedDocumentIds(this.data.zoteroLinks));
			const backgroundMoved = settleNotebookBackground(this.data, notebookBackgroundOn(this.data.notebookBackground, this.entitlement()));
			if (marginNotesMoved || zoteroSwitchesMoved || backgroundMoved) await this.saveData(this.data);
			const opened = await this.openSource(!auto);
			transport = opened.transport;
			session = opened.session;
			const result = await runSync(
				{
					api: session.api,
					// Both configured folder sets resolve to the vault's real casing here, before any
					// path is derived from them -- see resolveFolderCasing for why (issue #73).
					tagRouter: new TagRouter(await resolveTagMapCasing(this.app.vault, this.data.tagFolderMap)),
					noteStore: this.noteStore(),
					...(await this.renderDeps()),
					// Kept from run to run, as a sync only draws what changed.
					onUndrawnTemplate: (template) => {
						this.data.undrawnTemplates = [...new Set([...(this.data.undrawnTemplates ?? []), template])].sort();
					},
					ocrBackend: this.countedOcr(backend),
					marginNotes: this.data.marginNotes,
					// The gate is re-asked per run, so a lapsed licence stops writing new keys without
					// touching what is already in the vault -- a sync that keeps working, minus the Pro part.
					frontmatter: frontmatterOn,
					actions: this.actionsSettings(),
					// Absent for a vault with no Zotero connection it may use, and that absence means the
					// sync runs exactly as it did before this feature existed. Present for a free vault with
					// a zotero.org key: it links and names the paper, and the pass itself skips the write
					// step (§5). A note rewritten without it loses its Zotero callout line and keeps its keys.
					zotero: zoteroPassFor(this.zoteroHost(), !auto),
					// Absent without Pro or with the switch off. What it records reaches `data.json` with the
					// checkpoint after each unit; a token is not needed to record (Readwise spec §11 P2).
					readwise: readwiseRecorderFor(this.data.readwise, this.entitlement(), {
						books: () => this.data.readwiseBooks,
						setBooks: (books) => {
							this.data.readwiseBooks = books;
						},
						vaultName: () => this.app.vault.getName(),
					}),
					// The live map, not a copy: the run reads it, and what it finds comes back as marks.
					vaultSends: () => this.data.vaultSends,
					now: () => this.nowIso(),
					onProgress: (progress) => this.showProgress(progress),
					shouldStop: () => this.shouldStop(),
					// "Sync now" tries a digest whose server did not answer at once, not an hour later: the
					// user pressing it has likely just started that server.
					manual: !auto,
					// Checkpoint after each document, so an interrupted sync can't strand written notes
					// without index rows and duplicate them on the next run.
					saveIndex: (index) => this.saveIndex(index),
				},
				this.data.syncIndex,
			);
			// Nobody to report to, and nothing left to save: the next instance speaks for the plugin now.
			if (this.handOver.unloaded) return false;

			// A background run the user stopped by hand is not a background run any more: they are at the
			// keyboard, watching, and owed the same reporting a manual sync gets.
			const speak = !auto || result.stopped;

			this.data.syncIndex = result.index;
			// What the listing found is what the Zotero links judge presence by (spec §2.5): a sent
			// document is on the tablet while listings keep finding it, tagged or not. `null` means the
			// run never listed -- the root hash was unchanged, so nothing on the tablet moved.
			if (result.documentIds !== null) this.data.zoteroLinks = markListed(this.data.zoteroLinks, result.documentIds, this.nowIso());
			// The vault's own sends by the same listing (send spec §5), on the live map: a rename or a
			// send made while the run went on is in it already.
			if (result.documentIds !== null) {
				const now = this.nowIso();
				this.data.vaultSends = dropExpired(markListedSends(this.data.vaultSends, result.documentIds, now), new Date(now));
			}
			// What the run found about each sent document, onto the same live map (§5).
			this.data.vaultSends = applySyncMarks(this.data.vaultSends, result.sendMarks ?? {});
			// The guess for *Tablet* (send spec §7): only a newer document than the one it came from moves it.
			if (result.screenSeen) this.data.vaultSend = noteScreenSeen(this.data.vaultSend, result.screenSeen);

			// The one-time pass that brings already-written notes up to the current managed key set
			// (#107, #109). Without it a vault that has settled would never receive a new key at all:
			// document-level change detection leaves an unchanged document unopened, so its note is
			// never rewritten.
			//
			// At the end of the run, because every row the run itself wrote is already stamped and the
			// filter then skips it -- and because a row whose document has left the device was orphaned
			// moments ago and is no longer chased. Costs nothing on a vault that is current: with no
			// stale row the pass returns before it lists anything.
			//
			// Not on a stopped run: the user asked for the run to end, and an unstamped row simply waits
			// for the next sync. Runs in a background sync too, otherwise anyone who only ever
			// auto-syncs would stay without the new keys for good.
			//
			// Its failure is its own, never the run's: every unit above is already checkpointed, and
			// letting it throw took the run's report down with it -- the unavailable notice, the
			// backend's warnings, `lastSyncAt` -- for pages that would then never be reported again.
			let backfillError: string | null = null;
			if (frontmatterOn && !result.stopped) {
				try {
					await backfillFrontmatter(session.api, this.noteStore(), this.data.syncIndex, { select: isStaleFrontmatter, saveIndex: () => this.saveIndex(this.data.syncIndex) });
				} catch (error) {
					console.warn("Tagged Sync: frontmatter backfill failed", error);
					backfillError = `frontmatter backfill failed: ${error instanceof Error ? error.message : String(error)}`;
				}
			}
			// Deliberately not stamped on a stopped run. `isIntervalSyncDue` counts from the last
			// *completed* sync, so stamping here would push the next auto-sync out by a full interval as
			// if the work had been done -- and leave "last synced" claiming a run that never finished.
			if (!result.stopped) this.data.lastSyncAt = this.nowIso();
			if (speak) this.maybeShowUnavailableNotice(result.unavailableOcrUnits, backend);
			// Saved either way: this is also the only call that persists what a backend wrote into its own
			// settings blob during the run (the local model records each page's duration there).
			await this.saveData(this.data);

			// A run that skipped units "succeeded" overall, but its errors are exactly what "Copy
			// diagnostics" is for -- they used to be console.warn only, leaving "Last error: none"
			// there. A clean run clears any stale error, so diagnostics reflects the latest sync. A stop
			// is not itself an error and contributes nothing here; only what the partial run hit does.
			const errors = backfillError === null ? result.skipErrors : [...result.skipErrors, backfillError];
			this.lastSyncError = errors.length > 0 ? errors.join("\n") : null;
			// Both kept when this run measured nothing: an idle sync would otherwise write "0 of 0" over
			// the figure a bug report needs.
			if (result.pageTranscriptionsConsidered > 0) this.lastPageTranscriptions = { reused: result.reusedPageTranscriptions, total: result.pageTranscriptionsConsidered };
			this.lastTextLayer = result.textLayer ?? this.lastTextLayer;

			this.applyStatus(outcomeStatus(result));
			const outcome = outcomeNotice({ stopped: result.stopped, notesWritten: result.notesWritten, background: auto });
			if (outcome !== null) this.say(outcome);
			// Both of these used to be console-only while the notice still reported plain success. A
			// stopped run's skips and failures are just as real as a completed one's.
			if (speak) this.reportPartialOutcomes(result);
			// Once per sent copy, and already marked said: a background run says these too (send spec §6.5).
			else for (const notice of vaultSendNoticeTexts(result.vaultSendNotices ?? [])) this.say(notice.message, notice.timeout);
			completed = !result.stopped;
		} catch (error) {
			this.lastSyncError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
			this.setStatus("failed", "Tagged Sync: sync failed");
			if (!auto) this.say(explainTransportError(transport, error, "sync"));
		} finally {
			await session?.close();
			// After every sync attempt -- one that changed nothing, one whose source could not be opened --
			// because that is how a failed push is retried (Readwise spec §11 P1, P22). Not on a run the
			// user stopped: they asked for it to end (§11 P16).
			if (!this.shouldStop()) await this.pushReadwise(!auto);
			// The same way: the tasks this run wrote go now, and an exchange needs no tablet either.
			if (!this.shouldStop()) await this.todoist.exchangeInRun();
			this.stopRequested = false;
			// Re-anchor the interval to this run so the next auto-sync counts from the last sync, not
			// from load — otherwise the launch sync's few-second offset makes the first tick fall short.
			this.rearmAutoSyncInterval();
		}
		return completed;
	}

	/**
	 * The Readwise push (Readwise spec §4.3), with Pro, the switch on and a token on this computer. The
	 * caller holds the run lock. Its failure is its own and never the sync's: what did not land stays
	 * pending, and the Connection line carries the state; a notice only when `speak` (§11 P17).
	 */
	private async pushReadwise(speak: boolean): Promise<void> {
		const token = this.readwiseToken();
		if (token === null || !readwiseRecordingOn(this.data.readwise, this.entitlement())) return;
		try {
			const failure = await pushToReadwise(this.data, createReadwiseClient(token), await tokenFingerprint(token));
			this.readwiseLastCheck = failure ?? "ok";
			await this.saveData(this.data);
			const notice = speak ? readwiseNotice(failure, this.data.readwiseBooks) : null;
			if (notice !== null) this.say(notice);
		} catch (error) {
			console.warn("Tagged Sync: the Readwise push failed", error);
		}
	}

	/** This computer's Readwise token, from Obsidian's Keychain (Readwise spec §2), or null. Never logged. */
	readwiseToken(): string | null {
		return this.secret(this.data.readwise.tokenSecret);
	}

	/** What this computer's Keychain holds under an entry's name, or null. Never logged. */
	private secret(name: string | null): string | null {
		return name !== null ? this.app.secretStorage.getSecret(name) || null : null;
	}

	/**
	 * (Re)installs the interval backstop after settings change, on load, or after each run (auto-sync spec
	 * §"Coexistence & scheduling"). Clears any existing timer first, then re-arms only when auto-sync
	 * is enabled with a non-null interval. Each tick fires an auto-sync only when the interval has
	 * actually elapsed since the last completed sync, so a manual `Sync now` pushes the next auto-run
	 * out rather than triggering a redundant one.
	 */
	rearmAutoSyncInterval(): void {
		if (this.autoSyncIntervalTimer !== null) {
			this.scheduler.clearInterval(this.autoSyncIntervalTimer);
			this.autoSyncIntervalTimer = null;
		}
		const { enabled, intervalHours } = this.data.autoSync;
		// Unloaded: a run that ends late re-arms too, and would leave a timer nothing can clear any more.
		if (!enabled || intervalHours === null || this.handOver.unloaded) return;
		// Deliberately not registerInterval(): that would pile up a leaked interval on every re-arm,
		// since registered intervals are only cleared on unload. This one id is cleared above and in
		// onunload.
		this.autoSyncIntervalTimer = this.scheduler.setInterval(() => {
			if (isIntervalSyncDue(this.data.lastSyncAt, intervalHours, this.scheduler.now())) void this.triggerAutoSync();
		}, intervalHours * 3_600_000);
	}

	/**
	 * A single gated background sync (auto-sync spec §"Money-safety gate"/§Failure). Every pre-flight
	 * check that fails just returns silently — no notice, no error: disabled, an in-flight sync, no
	 * connection, or a metered backend the user hasn't consented to auto-run. Only a clean gate reaches
	 * the actual run.
	 */
	private async triggerAutoSync(): Promise<void> {
		const entry = ocrBackendEntry(this.data.ocrBackend);
		const blocked = backgroundRunBlocked({
			enabled: this.data.autoSync.enabled,
			running: this.syncing,
			// The primary alone, and deliberately not "any source in the chain". A vault whose primary is
			// a tablet it never finished pairing has a setup to finish, and a fallback does not rescue
			// that: `openTransportChain` only goes to the fallback when the primary was *unreachable*, so
			// letting this through would start a run that fails rather than one that recovers. It is the
			// same line `preflightRun` draws for a manual sync, which says "Pair with your reMarkable
			// first" instead of quietly syncing from somewhere else.
			connected: this.transport().status().connected,
			reachable: await this.autoSyncSourceReachable(),
			backgroundConsent: backgroundConsentGiven(entry, this.data.llmProviders[this.data.ocrBackend] ?? {}),
		});
		if (blocked !== null) {
			// The one refusal that says something the user might want to know: their tablet was asleep, so
			// this run did nothing. Said in the status bar rather than a notice -- a background run must
			// never interrupt -- and with its own icon, because a cross every night is how a status bar
			// stops being read.
			if (blocked === "device-unreachable") {
				this.setStatus("asleep", "Tagged Sync: reMarkable not reachable", {
					detail: "The last background sync was skipped because your reMarkable did not answer.",
				});
				// The push needs no tablet (Readwise spec §11 P22). It takes the run lock itself, so it
				// never overlaps a run's push.
				if (!this.syncing) {
					this.syncing = true;
					try {
						await this.pushReadwise(false);
					} finally {
						this.syncing = false;
					}
				}
			}
			return;
		}
		// Resolved only now, because resolving is not free: it constructs adapters and can raise a
		// fallback notice. Everything decidable without one has been decided above.
		await this.refreshLicenceIfGated(true);
		const backend = this.resolveOcrBackend(true);
		if (autoSpendBlocked(backend.metered, this.data.autoSync.autoTranscribeMetered) !== null) return;
		// Claimed here rather than at the top: the gates above can decide not to run at all, and a tick
		// that holds the lock while deciding makes `isSyncing()` -- and the Stop sync command with it --
		// lie about a run that never starts. The read above is only fast feedback; this is the gate.
		if (!this.claimRun().start) return;
		try {
			await this.runSyncNow(backend, true);
		} finally {
			this.releaseRun();
		}
	}

	/**
	 * Is there any point starting a background run?
	 *
	 * Only the direct-device transport can answer this cheaply, and only it needs to: the cloud is
	 * either reachable or the run fails in a second, while a sleeping tablet holds a connection open
	 * until it times out -- on every tick, all night. A chain with a cloud in it is always worth
	 * trying, because the fallback is exactly what a sleeping tablet is for.
	 */
	private async autoSyncSourceReachable(): Promise<boolean> {
		const chain = this.transportChain();
		if (chain.primary.id !== "ssh" || chain.fallback !== null) return true;
		// The cable counts as reachable too, exactly as it does for a real run: a tablet plugged in
		// after its Wi-Fi address went stale would otherwise be "asleep" in the background forever.
		return (await reachableHost(this.data.ssh.host, this.data.ssh.port)) !== null;
	}

	/** Wiring only: `sync-notices.ts` decides which of the five are said, in what words and in what order. */
	private reportPartialOutcomes(result: PartialOutcome): void {
		for (const notice of partialOutcomeNotices(result)) this.say(notice.message, notice.timeout);
	}

	/**
	 * Once, on the first sync that produces an `unavailable` unit; then never again. Caller persists
	 * `this.data`. A backend that is unavailable *for now* -- the downloaded model, selected before its
	 * download -- has its own sentence, said on every watched sync until the download is done.
	 */
	private maybeShowUnavailableNotice(unavailableOcrUnits: number, backend: OcrBackendAdapter): void {
		if (backend instanceof UnavailableOcrBackend && backend.notReadyNotice) {
			const notReady = modelNotReadyNotice(unavailableOcrUnits);
			if (notReady !== null) this.say(notReady, LONG_NOTICE_MS);
			return;
		}
		const notice = platformGapNotice({
			unavailableUnits: unavailableOcrUnits,
			alreadyShown: this.data.ocrUnavailableNoticeShown,
			alternativesExist: hasAlternativeBackends(ocrBackendEntries()),
		});
		if (notice === null) return;
		this.data.ocrUnavailableNoticeShown = true;
		this.say(notice, LONG_NOTICE_MS);
	}

	/**
	 * The Actions settings of one run: the sync and both re-transcribe commands write the block the same
	 * way. Asked once per run, like the frontmatter gate: the prompt and the block have to agree, and a
	 * lapsed licence reads pages with today's prompt and writes no new block: a note that has one keeps it
	 * as last written, with a line saying since when it no longer updates.
	 */
	private actionsSettings(): ActionsSettings {
		return {
			on: actionsOn(this.data.actions, this.entitlement()),
			// "Automatic" becomes the system's order here, once per run: the engine never reads `navigator`.
			dateOrder: dateOrderFor(this.data.dateOrder, navigator.languages),
			// Read here, at each run, so an edit in the settings reaches the next page read without a reload.
			signTable: this.data.signTable,
			heading: this.data.actionsHeading,
			tag: this.data.actionsTag,
			books: this.data.actionsInBooks,
		};
	}

	/** What writing a render takes: the sync and both re-transcribe commands write the same PDF (searchable-pdf spec §2.5). */
	private async renderDeps(): Promise<Pick<SyncDeps, "attachmentStore" | "attachmentsFolder" | "layerReader" | "notebookBackground">> {
		return {
			// Asked per run, so a licence that ended draws no new backgrounds, and takes none away either.
			notebookBackground: notebookBackgroundOn(this.data.notebookBackground, this.entitlement()),
			attachmentStore: createAttachmentStore(this.app.vault),
			// Resolved to the vault's real casing before any path is derived from it (issue #73).
			attachmentsFolder: await resolveFolderCasing(this.app.vault, normalizePath(normalizeAttachmentsFolder(this.data.attachmentsFolder))),
			// Every backend's text layer is placed on Vision's boxes: the same Vision as the backend, so
			// its probe runs once. None off a Mac or below macOS 13: the render gets no layer there (spec §2.6).
			layerReader: visionPlatformSupported() ? visionBackend() : undefined,
		};
	}

	/**
	 * Re-runs OCR over every already-synced note and rewrites just its transcript and render (spec §8.4). Opt-in
	 * and confirmed first, because for LLM-vision it re-fetches every `.rm` and spends money -- a
	 * destructive-by-cost operation must never be automatic.
	 */
	async reTranscribeAll(): Promise<void> {
		// Not a claim: this only spares the user a dialog they would be refused after. The lock is
		// taken below, once they have actually said yes.
		const preflight = preflightRun(this.runConditions());
		if (!preflight.start) {
			this.say(preflight.notice);
			return;
		}

		if (preflight.refreshLicence) await this.refreshLicence(false);
		const backend = this.resolveOcrBackend();
		const unitCount = reTranscribableUnits(this.data.syncIndex.rows);
		if (unitCount === 0) {
			this.say(NOTHING_SYNCED_NOTICE);
			return;
		}
		const confirmed = await confirmDialog(
			this.app,
			"Re-transcribe synced notes",
			reTranscribeConfirmation({
				unitCount,
				backendId: backend.id,
				// Off the resolved adapter, not the chosen id: a paid backend that fell back to a free
				// one spends nothing, and would otherwise be warned about anyway.
				metered: backend.metered,
				timeCaveat: this.reTranscribeTime(unitCount),
				pdfs: this.data.marginNotes || this.readsForActions(backend),
			}),
			"Re-transcribe",
		);
		if (!confirmed) return;

		// The dialog may have sat open for minutes, so nothing the pre-flight established is still
		// known -- the connection can have gone too. Said out loud rather than returning quietly: the
		// user has just pressed the button.
		const claim = this.claimRun();
		if (!claim.start) {
			this.say(claim.notice);
			return;
		}
		await this.runReTranscribeAll(backend);
	}

	/**
	 * The run behind "Re-transcribe all synced notes", and behind the re-read switching Actions on starts
	 * (`reRead`, see `askActionsReRead`): each has asked its own question first. The caller holds the run
	 * lock ({@link claimRun}); this releases it.
	 */
	private async runReTranscribeAll(backend: OcrBackendAdapter, reRead?: ActionsReRead): Promise<void> {
		this.stopRequested = false;
		this.setStatus("busy", "Tagged Sync: re-transcribing…");
		let transport = this.transportChain().primary;
		let session: TransportSession | null = null;
		let readDigests = false;
		try {
			const opened = await this.openSource();
			transport = opened.transport;
			session = opened.session;
			// The tablet answered, so the re-read the switch-on question started has started: the question is answered.
			if (reRead !== undefined) await this.markActionsQuestionAsked();
			const { updated, unreadPages, index, stopped, digestRowKeys } = await reTranscribeAll(
				{
					api: session.api,
					noteStore: this.noteStore(),
					...(await this.renderDeps()),
					ocrBackend: this.countedOcr(backend),
					actions: this.actionsSettings(),
					now: () => this.nowIso(),
					reRead,
					onProgress: (progress) => this.showProgress(progress),
					shouldStop: () => this.shouldStop(),
					// Checkpoint after each note, so an interrupted re-transcribe can't leave notes whose
					// stored blockHash no longer describes them -- the next sync would read those as hand
					// edits and never touch them again.
					saveIndex: (index) => this.saveIndex(index),
				},
				this.data.syncIndex,
			);
			// Carries the refreshed block hashes -- without saving, the next sync would read this
			// re-transcribe as a hand edit and refuse to update every note it touched.
			this.data.syncIndex = index;
			// The margin notes and the tasks of a PDF are read by a sync alone. Saved before it: if it
			// cannot start, the next one reads them.
			const forActions = this.readsForActions(backend);
			readDigests = !stopped && (this.data.marginNotes || forActions) && digestRowKeys.length > 0;
			if (readDigests) this.data.syncIndex = invalidateRows(index, digestRowKeys, forActions);
			await this.saveData(this.data);
			if (stopped) {
				// The notes it did reach keep their fresh transcripts; the rest keep the old ones, and
				// running the command again picks them up.
				this.setStatus("stopped", `Tagged Sync: stopped · re-transcribed ${updated} note(s)`);
				this.say(`Re-transcribe stopped. ${updated} note(s) refreshed; the rest are unchanged.`);
			} else {
				this.setStatus("ok", `Tagged Sync: re-transcribed ${updated} note(s)`);
				// A vault of PDFs alone rewrites nothing here: the sync that follows says what it did.
				if (updated > 0 || !readDigests) this.say(unreadPages === 0 ? `Re-transcribed ${updated} note(s).` : `Re-transcribed ${updated} note(s). ${unreadPagesSentence(unreadPages)}`);
			}
			// The backend's own sentences, raised as a sync raises them: "Is it running?" for a closed local
			// server. Not folded into the notice above -- across many notes the first warning may belong to
			// another note than the unread pages. Only after unread pages: then pages were sent, and the
			// tally starts over on the first send, so it describes this run.
			if (unreadPages > 0) for (const notice of backendWarningNotices(this.lastOcrTally?.warnings ?? [])) this.say(notice.message, notice.timeout);
		} catch (error) {
			this.lastSyncError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
			this.setStatus("failed", "Tagged Sync: re-transcribe failed");
			this.say(explainTransportError(transport, error, "sync"));
		} finally {
			await session?.close();
			this.releaseRun();
			this.stopRequested = false;
		}
		if (readDigests) await this.syncNow();
	}

	/** The selected backend's own sentence on how long reading `units` takes, or "" where it has none (`OcrBackendEntry.reTranscribeCaveat`). */
	private reTranscribeTime(units: number): string {
		const entry = ocrBackendEntry(this.data.ocrBackend);
		return entry?.reTranscribeCaveat?.(this.data.llmProviders[entry.id] ?? {}, units) ?? "";
	}

	/**
	 * The question switching Actions on asks (Actions spec ticket 11): read the handwritten pages already
	 * synced again, so their tasks are listed? Yes starts that re-read through the command's own run, over
	 * the notes the question counted (`planActionsReRead`), without the command's question; no keeps only
	 * the switch.
	 *
	 * Asked once, and remembered in `data.json`, so turning the switch off and on, or a restart, asks
	 * nothing. It counts as asked once it is answered Skip (closing the dialog is a Skip) or once the
	 * re-read has started: a yes the run refuses -- not connected, a sync running, the tablet out of reach
	 * -- leaves it to be asked again, and says so. Not asked -- and so still to come too -- where a yes
	 * could list no task: Actions not allowed, a reader that keeps no signs (the notice under the switch
	 * says why), or no handwritten page left to read for Actions.
	 *
	 * A question still to come is asked at the next switch-on, or `afterSync`: at the end of the next sync
	 * started by hand. Such a sync that leaves no page to read again settles it, as every page is then read
	 * for Actions; otherwise a sign added to the table later would bring the question up after a sync.
	 */
	async askActionsReRead(afterSync = false): Promise<void> {
		// A switch turned off and on while the pages are counted, or while the question is open, must not ask twice.
		if (this.askingActionsQuestion || this.data.actionsQuestionAsked || !actionsOn(this.data.actions, this.entitlement())) return;
		// The adapter the re-read would run, as the sync asks it: one that fell back to Apple Vision keeps none.
		const backend = this.resolveOcrBackend(true);
		if (backend.keepsSigns === "none") return;
		this.askingActionsQuestion = true;
		try {
			const plan = await planActionsReRead(this.data.syncIndex, createNoteStore(this.app), this.actionsSettings());
			if (plan.syncKeys.size === 0) {
				if (afterSync) await this.markActionsQuestionAsked();
				return;
			}
			const question = actionsReReadConfirmation({ pageCount: plan.pages, backendId: backend.id, metered: backend.metered, timeCaveat: this.reTranscribeTime(plan.pages) });
			if (!(await confirmDialog(this.app, ACTIONS_RE_READ_TITLE, question, "Read again", { cancelText: "Skip" }))) {
				await this.markActionsQuestionAsked();
				return;
			}
			// The licence before the lock, as the command reads it: a check that fails cannot hold the lock.
			const preflight = preflightRun(this.runConditions());
			if (preflight.start && preflight.refreshLicence) await this.refreshLicence(false);
			// A licence that has just ended leaves no Actions to read for; its own notice says so.
			if (actionsOn(this.data.actions, this.entitlement())) {
				const claim = this.claimRun();
				if (claim.start) {
					await this.runReTranscribeAll(this.resolveOcrBackend(), plan);
				} else {
					this.say(claim.notice);
				}
			}
			// Refused, or the tablet could not be reached: the notice before this one said why.
			if (!this.data.actionsQuestionAsked) this.say(ACTIONS_ASKED_AGAIN_NOTICE);
		} finally {
			this.askingActionsQuestion = false;
		}
	}

	/** Asks {@link askActionsReRead} without making the caller wait; a failure is shown and logged rather than left unhandled. */
	offerActionsReRead(afterSync = false): void {
		this.askActionsReRead(afterSync).catch((error: unknown) => {
			this.say(`Could not ask whether to read synced pages for Actions: ${error instanceof Error ? error.message : String(error)}`);
			console.error("Tagged Sync: could not ask whether to read synced pages for Actions", error);
		});
	}

	/** Remembers in `data.json` that the question switching Actions on was answered (`askActionsReRead`). */
	private async markActionsQuestionAsked(): Promise<void> {
		this.data.actionsQuestionAsked = true;
		await this.saveData(this.data);
	}

	/** Whether a run with this backend reads for Actions: on, let through by the licence, and with a reader that keeps the signs. */
	private readsForActions(backend: Pick<OcrBackendAdapter, "keepsSigns">): boolean {
		return this.actionsSettings().on && backend.keepsSigns !== "none";
	}

	/**
	 * Makes the handwriting on a PDF due to be read again, its margin notes and its tasks, after asking
	 * where that costs money. True when a sync should now read it. Saved first: if the sync cannot start,
	 * the next one does it.
	 */
	private async readDigestAgain(noteName: string, syncKey: string, backend: Pick<OcrBackendAdapter, "id" | "metered" | "keepsSigns">): Promise<boolean> {
		const forActions = this.readsForActions(backend);
		if (!this.data.marginNotes && !forActions) {
			this.say(MARGIN_NOTES_OFF_NOTICE);
			return false;
		}
		const question = reReadDigestConfirmation({ noteName, backendId: backend.id, metered: backend.metered });
		if (question !== null && !(await confirmDialog(this.app, "Re-transcribe this note", question, "Re-transcribe"))) return false;
		this.data.syncIndex = invalidateRows(this.data.syncIndex, [syncKey], forActions);
		await this.saveData(this.data);
		return true;
	}

	/**
	 * Re-runs OCR over the one note on screen and rewrites just its transcript and render
	 * (selective-re-transcribe spec §4). Repairing one bad transcript used to cost a whole-vault run.
	 *
	 * The order of the steps is the design: every free check runs before every expensive one, so no
	 * refusal ever costs money and nothing is asked that is about to be refused anyway. The index
	 * lookup and the row's status are free and come first; the lock and the device come next; the
	 * dialog comes last, once the page count is known and can be quoted.
	 */
	async reTranscribeNote(file: TFile): Promise<void> {
		// With its status, not filtered to `active`: filtering would make a notebook the user deleted
		// from the device indistinguishable from a note that was never synced, and give it the wrong
		// sentence (spec §3).
		const row = rowForNotePath(this.data.syncIndex.rows, file.path);
		if (row === undefined) {
			this.say(NOTE_NOT_SYNCED_NOTICE);
			return;
		}
		if (row.status !== "active") {
			this.say(NOTEBOOK_GONE_NOTICE);
			return;
		}

		// Pre-flight and the lock in one step, as `syncNow` takes them: the dialog here comes after the
		// device has been asked, so there is no window between deciding and claiming.
		const claim = this.claimRun();
		if (!claim.start) {
			this.say(claim.notice);
			return;
		}
		this.stopRequested = false;
		// The full status bar, exactly as a sync: a run that holds the global lock while showing
		// nothing globally sends the user hunting for a run they cannot see (spec §6.4).
		this.setStatus("busy", "Tagged Sync: re-transcribing…");
		let transport = this.transportChain().primary;
		let session: TransportSession | null = null;
		let readDigest = false;
		try {
			if (claim.refreshLicence) await this.refreshLicence(false);
			const backend = this.resolveOcrBackend();
			const opened = await this.openSource();
			transport = opened.transport;
			session = opened.session;
			const { outcome, index, unreadPages } = await reTranscribeNote(
				{
					api: session.api,
					noteStore: this.noteStore(),
					...(await this.renderDeps()),
					ocrBackend: this.countedOcr(backend),
					actions: this.actionsSettings(),
					now: () => this.nowIso(),
					onProgress: (progress) => this.showProgress(progress),
					shouldStop: () => this.shouldStop(),
					confirm: async ({ pageCount, handEdited, rewritesActions }) => {
						const question = reTranscribeNoteConfirmation({
							noteName: file.basename,
							pageCount,
							backendId: backend.id,
							// Off the resolved adapter, not the chosen id: a paid backend that fell back to
							// a free one spends nothing.
							metered: backend.metered,
							handEdited,
							rewritesActions,
						});
						// Nothing worth asking: a free backend on a note nobody has touched just runs.
						return question === null || (await confirmDialog(this.app, "Re-transcribe this note", question, "Re-transcribe"));
					},
				},
				row,
				this.data.syncIndex,
			);
			// The two outcomes that rewrote the note. Everything else left it exactly as it was.
			const rewrote = outcome === "written" || outcome === "emptied";
			if (rewrote) {
				// Carries the refreshed block hash -- without saving, the next sync would read this
				// re-transcribe as a hand edit and refuse to touch the note again. One document is one
				// save, which is why the engine keeps no checkpoint of its own.
				await this.saveIndex(index);
			}
			// The run's first backend warning is the why -- "Is it running?" for a closed local server.
			// Current here: a page that went unread was sent, and the tally starts over on the first send.
			const notice = reTranscribeNoteNotice(outcome, file.basename, unreadPages, this.lastOcrTally?.warnings[0]);
			if (notice !== null) this.say(notice);
			if (outcome === "pdf-digest" && !this.handOver.unloaded) readDigest = await this.readDigestAgain(file.basename, row.syncKey, backend);
			// Every outcome leaves a final status: the bar was set to busy above, and a refusal that
			// left it there would spin over a run that is long over.
			if (outcome === "stopped") this.setStatus("stopped", "Tagged Sync: stopped · nothing changed");
			else if (rewrote) this.setStatus("ok", `Tagged Sync: re-transcribed "${file.basename}"`);
			else this.setStatus("ok", "Tagged Sync: nothing changed");
		} catch (error) {
			this.lastSyncError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
			this.setStatus("failed", "Tagged Sync: re-transcribe failed");
			this.say(explainTransportError(transport, error, "sync"));
		} finally {
			await session?.close();
			this.releaseRun();
			this.stopRequested = false;
		}
		// Out here because it takes the lock this run has just let go of.
		if (readDigest) await this.syncNow();
	}

	/**
	 * The settings toggle behind Frontmatter properties (Pro). Turning it on runs the one-time
	 * backfill pass (needs the device listing for tags and metadata, so it takes the run lock and a
	 * session); turning it off runs the cleanup pass, which is vault-local. Both passes are explicit
	 * and idempotent -- see `frontmatter-pass.ts`. The toggle is only persisted `true` once the
	 * backfill could actually start, so "on" never silently means "on, but half the vault has no keys
	 * because the tablet was unreachable".
	 */
	async setFrontmatterEnabled(enabled: boolean): Promise<void> {
		if (!enabled) {
			// Vault-local, but still one writer at a time: a sync running right now would race it.
			if (this.syncing) {
				this.say("A sync is running. Try again when it has finished.");
				return;
			}
			this.syncing = true;
			try {
				this.data.frontmatter = false;
				await this.todoist.settled();
				const cleaned = await cleanupFrontmatter(this.noteStore(), this.data.syncIndex);
				await this.saveData(this.data);
				this.say(cleaned === 0 ? "Frontmatter properties are off." : `Frontmatter properties are off. Removed them from ${cleaned} note(s).`);
			} finally {
				this.releaseRun();
			}
			return;
		}

		const claim = this.claimRun();
		if (!claim.start) {
			this.say(claim.notice);
			return;
		}
		this.setStatus("busy", "Tagged Sync: writing frontmatter…");
		let transport = this.transportChain().primary;
		let session: TransportSession | null = null;
		try {
			if (claim.refreshLicence) await this.refreshLicence(false);
			const opened = await this.openSource();
			transport = opened.transport;
			session = opened.session;
			// Persisted before the pass rather than after: from here on, every note the pass or an
			// interrupted retry misses is still picked up the next time its notebook syncs.
			this.data.frontmatter = true;
			const result = await backfillFrontmatter(session.api, this.noteStore(), this.data.syncIndex, { saveIndex: () => this.saveIndex(this.data.syncIndex) });
			this.setStatus("ok", `Tagged Sync: frontmatter on ${result.written} note(s)`);
			this.say(
				result.skipped === 0
					? `Frontmatter properties are on. Wrote them into ${result.written} note(s).`
					: `Frontmatter properties are on. Wrote them into ${result.written} note(s); ${result.skipped} could not be reached and will catch up on their next sync.`,
			);
		} catch (error) {
			this.lastSyncError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
			this.setStatus("failed", "Tagged Sync: frontmatter backfill failed");
			this.say(explainTransportError(transport, error, "sync"));
		} finally {
			// Saved either way: the pass mutates index rows as it goes, and an interrupted run must not
			// strand notes that already carry keys without the rows that say the plugin owns them.
			await this.saveData(this.data);
			await session?.close();
			this.releaseRun();
		}
	}
}
