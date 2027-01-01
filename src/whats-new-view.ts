import { type App, ItemView, type WorkspaceLeaf } from "obsidian";
import actionsPage from "./assets/actions-page.webp";
import type TaggedSyncPlugin from "./main";
import { selectedKeepsSigns } from "./ocr-registry";
import type { SettingsGroup } from "./settings-tab";
import { type ActionsHere, actionsHere, actionsStep, type ActionsStep, backgroundStep, type BackgroundStep, type ReleaseTab, WHATS_NEW_RELEASE } from "./whats-new";

/**
 * The two tabs of `whats-new.ts`, drawn. Text and picture are in the bundle, so neither tab makes a
 * request. Obsidian brings an open tab back after a restart, so both draw themselves from the plugin
 * alone and are handed no state.
 */

export const RELEASE_VIEW_TYPES: Record<ReleaseTab, string> = {
	"whats-new": "tagged-sync-whats-new",
	welcome: "tagged-sync-welcome",
};

const REPOSITORY_URL = "https://github.com/thomas-hochbichler/obsidian-remarkable-tagged-sync";
const BACKGROUND_GUIDE_URL = `${REPOSITORY_URL}#notebook-background-pro`;
const ACTIONS_GUIDE_URL = `${REPOSITORY_URL}#actions-tasks-from-your-signs-pro`;
const TODOIST_GUIDE_URL = `${REPOSITORY_URL}#todoist`;
const SETUP_GUIDE_URL = `${REPOSITORY_URL}#install-and-set-up`;
const CHANGELOG_URL = `${REPOSITORY_URL}/blob/main/CHANGELOG.md`;

// Named rather than written where they are used: the sentence-case rule reads a literal there and would
// have "Tagged Sync" and "Actions", the product's own names, in lower case.
const WELCOME_TITLE = "Welcome to Tagged Sync";
const WHATS_NEW_TITLE = "What's new in Tagged Sync";
const ACTIONS_INTRO =
	"Put a sign in front of a line while you write, or write beside a checkbox of your template. After the sync, the note lists the line under Actions. It is off until you turn it on.";
const PICTURE_CAPTION =
	'The meeting is made up, the result is real. Select a task to see the line it came from. I wrote "printer", and the model read "printers".';
const BOXES_TITLE = "New: the checkboxes of your template count too";
const BOXES_INTRO =
	"Write beside a checkbox that your template prints, and the line becomes a task. Tick or cross the box, and the task is done. The box has to stand in front of the line. A task under a printed heading gets it as a tag, such as #urgent. With a cloud model, what the template prints goes to your provider together with the page.";
const PDF_TITLE = "New: tasks from PDFs";
const PDF_INTRO =
	"A PDF made to write on, such as a planner or a form, gives its tasks too: from your signs, and from the checkboxes it prints. For books and articles, switch on Actions in books and articles in the settings. Then a sign in the margin makes a task, and a margin note without a sign stays a note.";
const PDF_TRANSCRIPT = "With Your notes on PDFs on, a planner or a form now gets a transcript instead of a digest, also without Pro.";
const CHANGE_TITLE = "New: change a task in the note";
const CHANGE_INTRO =
	"You can reword and reschedule a task under Actions now, and the note keeps updating. Your words stay until you change the line on the tablet, and your due date until the page names another day.";
const DEADLINE_INTRO = 'Write "Deadline 30/12" above your tasks, and every task on the page without a date of its own is due that day.';
const TODOIST_TITLE = "New: your handwritten tasks in Todoist";
const TODOIST_INTRO =
	"Connect your Todoist account under Todoist in the settings, and the open tasks under Actions go there, with their due date, their tags as labels and a link to the note. Tick, reword or reschedule a task on either side, and the other follows. A task that leaves the note is completed in Todoist, never deleted.";
const TODOIST_TERMS =
	"Part of Pro, and off until you turn it on. The words of the tasks and the names of your vault, folders and notes go to Todoist's servers in the U.S. Not created by, affiliated with, or supported by Todoist.";
const ACTIONS_HERE_TITLE = "Will Actions work here?";
const BACKGROUND_TITLE = "New: your template in the PDF ";
const BACKGROUND_INTRO =
	"With Notebook background, the PDF of a notebook shows the lines, boxes and headings of your template under your handwriting, as in the picture above. This is off too until you turn it on. Then a sync draws your notebooks' PDFs again and keeps the transcripts.";
const TEMPLATES_WHICH =
	"Both work for templates you installed, from Methods or your own, and for the tablet's own common ones in portrait. The PDF of a page on any other template stays white for now.";

/**
 * The invented meeting page in the picture, as a real sync read it -- "printers" is a misreading, kept.
 * The order is that of the lines on the page: `styles.css` places the band over a line by its number here.
 */
const PAGE_TASKS: readonly { text: string; done?: true; tag?: string; due?: string }[] = [
	{ text: "Send the draft to Ben by Friday", due: "2027-01-08" },
	{ text: "Call the printers tomorrow", due: "2027-01-06" },
	{ text: "Order new business cards", done: true },
	{ text: "Book the room for the workshop" },
	{ text: "Check the numbers with Anna by 15 January", due: "2027-01-15" },
	{ text: "Demo for team Thu 14:00", tag: "#event", due: "2027-01-07" },
];

const SIGNS: readonly [sign: string, meaning: string, tag?: string][] = [
	["•", "open task"],
	["X", "done, also drawn over the dot"],
	["○", "open task with the tag ", "#event"],
	["☐", "open task, printed by your template"],
];

const FIXED: readonly string[] = [
	"A page keeps the text below a small heading of its own when another page changes. If text is missing in a note, open it and run Re-transcribe this note.",
	'"Deadline 30.12." at the top of a page is no longer taken for the day the page was written.',
	"When Qwen3-VL-8B reads an @ at the start of a line, it now reads that line a second time.",
];

const EARLIER: readonly [title: string, text: string][] = [
	["1.12.0: Send from the vault", "Send the open note or PDF to your tablet. Tag it there, and the next sync brings your annotations back as one note."],
	["1.11.0: Highlights to Readwise (Pro)", "Every sync puts the highlights of your annotated PDFs, EPUBs and typed pages into your Readwise library."],
];

const FIRST_STEPS: readonly [title: string, text: string][] = [
	["Connect your reMarkable", "With a one-time code from reMarkable's website. You do this once."],
	["Tag a notebook on the tablet", 'Any tag will do, for example "sync".'],
];
/** The last step ends in a transcript only where something transcribes: off macOS nothing does until it is set up. */
const LAST_STEP = "Choose a folder for the tag, then sync";
const ARRIVES_TRANSCRIBED = "The notebook arrives there with its handwriting transcribed.";
const ARRIVES_DRAWN = "The notebook arrives there as you drew it. To get its text too, choose a model under Transcription in the settings.";

/** `group` is the part of the settings a button opens; `null` turns the feature on right here. */
type StepButton = { text: string; group: SettingsGroup | null };

const BACKGROUND_BUTTONS: Record<BackgroundStep, StepButton> = {
	"get-pro": { text: "Open settings", group: "pro" },
	"turn-on": { text: "Turn on Notebook background", group: null },
	"open-settings": { text: "Open background settings", group: "vault" },
};

const ACTIONS_BUTTONS: Record<ActionsStep, StepButton> = {
	"get-pro": { text: "Open settings", group: "pro" },
	"choose-model": { text: "Choose another model", group: "transcription" },
	"turn-on": { text: "Turn on Actions", group: null },
	"open-settings": { text: "Open Actions settings", group: "pro" },
};

abstract class ReleaseView extends ItemView {
	navigation = false;

	constructor(
		leaf: WorkspaceLeaf,
		protected readonly plugin: TaggedSyncPlugin,
	) {
		super(leaf);
	}

	async onOpen(): Promise<void> {
		this.contentEl.empty();
		this.contentEl.addClass("tagged-sync-release");
		this.draw(this.contentEl.createDiv({ cls: "tagged-sync-release-page" }));
	}

	protected abstract draw(page: HTMLElement): void;

	protected button(parent: HTMLElement, text: string, onClick: () => unknown, cls = ""): void {
		parent.createEl("button", { text, cls }).addEventListener("click", () => void onClick());
	}
}

export class WelcomeView extends ReleaseView {
	icon = "tablet";

	getViewType(): string {
		return RELEASE_VIEW_TYPES.welcome;
	}

	getDisplayText(): string {
		return WELCOME_TITLE;
	}

	protected draw(page: HTMLElement): void {
		page.createEl("p", { text: WELCOME_TITLE, cls: "tagged-sync-release-small" });
		page.createEl("h1", { text: "Your reMarkable notes, in this vault" });
		page.createEl("p", {
			text: "Tag a notebook or PDF on the tablet, and the next sync puts it into the folder you chose. Handwriting is read on this computer unless you choose a cloud model yourself.",
		});
		page.createEl("h2", { text: "Three steps to your first note" });
		const steps = page.createEl("ol", { cls: "tagged-sync-release-steps" });
		const arrives = this.plugin.data.ocrBackend === "off" ? ARRIVES_DRAWN : ARRIVES_TRANSCRIBED;
		for (const [title, text] of [...FIRST_STEPS, [LAST_STEP, arrives]]) {
			const step = steps.createEl("li");
			step.createEl("strong", { text: title });
			step.createDiv({ text });
		}
		const bar = page.createDiv({ cls: "tagged-sync-release-bar" });
		this.button(bar, "Connect your reMarkable", () => this.plugin.openSettings("connection"), "mod-cta");
		this.button(bar, "Read the guide", () => window.open(SETUP_GUIDE_URL));
		page.createEl("h2", { text: "What it can do later" });
		const later = page.createEl("ul");
		later.createEl("li", { text: "Bring your highlights and margin notes on PDFs back as a digest." });
		later.createEl("li", { text: "Send a note or PDF from the vault to the tablet." });
	}
}

export class WhatsNewView extends ReleaseView {
	icon = "sparkles";
	private backgroundButtonEl!: HTMLElement;
	private actionsButtonEl!: HTMLElement;
	private worksHereEl!: HTMLElement;
	private showAgainEl!: HTMLInputElement;
	/** What the two buttons and *Will it work here?* were last drawn from; `null` until the tab is drawn at all. */
	private drawn: string | null = null;

	getViewType(): string {
		return RELEASE_VIEW_TYPES["whats-new"];
	}

	getDisplayText(): string {
		return WHATS_NEW_TITLE;
	}

	protected draw(page: HTMLElement): void {
		page.createEl("p", { text: `${WHATS_NEW_TITLE} ${WHATS_NEW_RELEASE}`, cls: "tagged-sync-release-small" });
		const heading = page.createEl("h1", { text: "Tasks you mark by hand are now tasks in Obsidian " });
		heading.createSpan({ text: "Pro", cls: "tagged-sync-release-pill" });
		page.createEl("p", { text: ACTIONS_INTRO });
		this.drawSheet(page.createDiv({ cls: "tagged-sync-release-sheet" }));
		page.createEl("p", { text: PICTURE_CAPTION, cls: "tagged-sync-release-small" });

		const bar = page.createDiv({ cls: "tagged-sync-release-bar" });
		this.actionsButtonEl = bar.createDiv();
		this.button(bar, "Read about Actions", () => window.open(ACTIONS_GUIDE_URL));
		const label = bar.createEl("label");
		this.showAgainEl = label.createEl("input", { attr: { type: "checkbox" } });
		label.createSpan({ text: "Show this after feature updates" });
		this.showAgainEl.addEventListener("change", () => {
			this.plugin.data.showWhatsNew = this.showAgainEl.checked;
			void this.plugin.saveData(this.plugin.data);
		});

		page.createEl("h2", { text: "Which signs count" });
		const signs = page.createDiv({ cls: "tagged-sync-release-signs" });
		for (const [sign, meaning, tag] of SIGNS) {
			const cell = signs.createDiv();
			cell.createEl("strong", { text: sign });
			const text = cell.createSpan({ text: meaning });
			if (tag !== undefined) text.createSpan({ text: tag, cls: "tagged-sync-release-pill" });
		}
		page.createEl("p", { text: "These are the signs to begin with. You can change them in the settings and add your own, each with a tag." });

		page.createEl("h2", { text: BOXES_TITLE });
		page.createEl("p", { text: BOXES_INTRO });

		page.createEl("h2", { text: PDF_TITLE });
		page.createEl("p", { text: PDF_INTRO });
		page.createEl("p", { text: PDF_TRANSCRIPT });

		page.createEl("h2", { text: CHANGE_TITLE });
		page.createEl("p", { text: CHANGE_INTRO });
		page.createEl("p", { text: DEADLINE_INTRO });

		page.createEl("h2", { text: TODOIST_TITLE });
		page.createEl("p", { text: TODOIST_INTRO });
		page.createEl("p", { text: TODOIST_TERMS });
		this.button(page.createDiv({ cls: "tagged-sync-release-bar" }), "Read about Todoist", () => window.open(TODOIST_GUIDE_URL));

		page.createEl("h2", { text: ACTIONS_HERE_TITLE });
		this.worksHereEl = page.createDiv();

		page.createEl("h2", { text: BACKGROUND_TITLE }).createSpan({ text: "Pro", cls: "tagged-sync-release-pill" });
		page.createEl("p", { text: BACKGROUND_INTRO });
		page.createEl("p", { text: TEMPLATES_WHICH });
		const backgroundBar = page.createDiv({ cls: "tagged-sync-release-bar" });
		this.backgroundButtonEl = backgroundBar.createDiv();
		this.button(backgroundBar, "Read about templates", () => window.open(BACKGROUND_GUIDE_URL));

		page.createEl("h2", { text: "Fixed in 1.14" });
		const fixed = page.createEl("ul");
		for (const text of FIXED) fixed.createEl("li", { text });

		page.createEl("h2", { text: "Earlier versions" });
		for (const [title, text] of EARLIER) {
			const version = page.createEl("details");
			version.createEl("summary", { text: title });
			version.createEl("p", { text });
		}
		page.createEl("p").createEl("a", { text: "All changes", href: CHANGELOG_URL });

		this.drawn = "";
		this.refresh();
		// A finished download and the end of a trial save nothing, so the user coming back to the tab asks again.
		page.addEventListener("pointerenter", () => this.refresh());
	}

	/** The page beside the tasks a sync made of it; the selected task marks its line. */
	private drawSheet(sheet: HTMLElement): void {
		const paper = sheet.createDiv({ cls: "tagged-sync-release-paper" });
		paper.createEl("img", {
			attr: { src: actionsPage, alt: "Handwritten meeting page on a template with lines and a margin. Tasks start with a dot, a done one with a cross, an event with a circle." },
		});
		const band = paper.createDiv({ cls: "tagged-sync-release-band" });
		const list = sheet.createEl("ul", { cls: "tagged-sync-release-tasks" });
		const rows = PAGE_TASKS.map(({ text, done, tag, due }) => {
			const row = list.createEl("li").createDiv({ attr: { role: "button", tabindex: "0" } });
			row.toggleClass("is-done", done === true);
			row.createSpan({ text, cls: "tagged-sync-release-task" });
			// Shown as in the note, not followed: the note it would lead to is not in this vault.
			row.createSpan({ text: "Page 1", cls: "tagged-sync-release-link" });
			if (tag !== undefined) row.createSpan({ text: tag, cls: "tagged-sync-release-pill" });
			if (due !== undefined) row.createSpan({ text: `📅 ${due}`, cls: "tagged-sync-release-due" });
			return row;
		});
		const select = (selected: number): void => {
			band.setAttribute("data-line", String(selected));
			rows.forEach((row, index) => row.setAttribute("aria-pressed", String(index === selected)));
		};
		rows.forEach((row, index) => {
			row.addEventListener("click", () => select(index));
			row.addEventListener("keydown", (event) => {
				if (event.key !== "Enter" && event.key !== " ") return;
				// Space would scroll the page away from the line it marks.
				event.preventDefault();
				select(index);
			});
		});
		select(0);
	}

	/**
	 * Draws again what depends on the vault, if that has changed: the licence, the backend and the
	 * switches can all change in the settings while this tab stays open behind them.
	 */
	refresh(): void {
		// A save can come between Obsidian building the tab and opening it.
		if (this.drawn === null) return;
		const { data } = this.plugin;
		this.showAgainEl.checked = data.showWhatsNew;
		const here: ActionsHere = {
			entitlement: this.plugin.entitlement(),
			on: data.actions,
			backend: data.ocrBackend,
			keepsSigns: selectedKeepsSigns(data.ocrBackend, data.llmProviders),
		};
		const background = backgroundStep(here.entitlement, data.notebookBackground);
		const actions = actionsStep(here);
		const lines = actionsHere(here);
		const drawn = [background, actions, ...lines].join("\n");
		if (drawn === this.drawn) return;
		this.drawn = drawn;

		this.stepButton(this.actionsButtonEl, ACTIONS_BUTTONS[actions], () => this.plugin.turnOnActions(), "mod-cta");
		this.stepButton(this.backgroundButtonEl, BACKGROUND_BUTTONS[background], () => this.plugin.turnOnNotebookBackground());
		this.worksHereEl.empty();
		for (const line of lines) this.worksHereEl.createEl("p", { text: line });
	}

	private stepButton(holder: HTMLElement, { text, group }: StepButton, turnOn: () => Promise<void>, cls = ""): void {
		holder.empty();
		this.button(holder, text, () => (group === null ? turnOn() : this.plugin.openSettings(group)), cls);
	}
}

/**
 * Opens a tab of its own, or brings the one already open to the front. Never `getLeaf(false)`: that
 * takes the tab the user is writing in.
 */
export async function openReleaseTab(app: App, tab: ReleaseTab): Promise<void> {
	const type = RELEASE_VIEW_TYPES[tab];
	const open = app.workspace.getLeavesOfType(type)[0];
	if (open !== undefined) {
		await app.workspace.revealLeaf(open);
		return;
	}
	await app.workspace.getLeaf("tab").setViewState({ type, active: true });
}

/** Tells every open *What's new* tab that the settings were saved. */
export function refreshWhatsNew(app: App): void {
	for (const { view } of app.workspace.getLeavesOfType(RELEASE_VIEW_TYPES["whats-new"])) {
		// Not one of ours while Obsidian holds a background tab back until it is looked at.
		if (view instanceof WhatsNewView) view.refresh();
	}
}
