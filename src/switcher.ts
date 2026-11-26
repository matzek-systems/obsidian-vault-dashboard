import { Modal, Notice, WorkspaceLeaf, setIcon } from "obsidian";
import type DashboardPlugin from "./main";
import { Arrival, DeskSeat, SeatWatch } from "./seat-watch";
import { appWindows, electronWindowOf, remote } from "./electron-window";
import { LayoutMode, layoutRects } from "./switcher-layout";
import { GROUP_MODES, GroupMode, Row, groupRows, laneOfPath, matches } from "./switcher-model";
import { WS_VIEW } from "./seat-send";
import { SessionInfo, arrivalLine, jumpTo, sessionInfo, settleArrival, typeToSeat } from "./desk";

/** Switcher: one list of everything open across every Obsidian window (seats, notes,
 *  arrivals), reachable from any of them. Each window's title bar gets a button, and the
 *  "open-switcher" command carries a hotkey. Choosing a row brings its window forward.
 *
 *  An arrival is routed, never answered here: hand it to a seat (its line is typed into the
 *  seat's input without Enter), mark it done, or park it. */

const BODY_CLASS = "vd-switcher";

export class Switcher {
	private buttons = new Map<Window, HTMLElement>();
	private off: (() => void) | null = null;
	private modal: SwitcherModal | null = null;

	constructor(private plugin: DashboardPlugin, private watch: SeatWatch) {}

	/** Put the button in every window's title bar and keep it there as windows open. */
	start(): void {
		if (this.off !== null) return;
		this.off = this.watch.onTick(() => this.syncButtons());
		this.syncButtons();
	}

	stop(): void {
		if (this.off === null) return;
		this.off();
		this.off = null;
		for (const [win, btn] of this.buttons) {
			btn.remove();
			if (!win.closed) win.document.body.classList.remove(BODY_CLASS);
		}
		this.buttons.clear();
	}

	/** Open the list in the window that has focus; a second call closes it. */
	toggle(): void {
		if (this.modal) { this.modal.close(); return; }
		this.modal = new SwitcherModal(this.plugin, this.watch, () => { this.modal = null; });
		this.modal.open();
	}

	private syncButtons(): void {
		const waiting = this.watch.seats().some(s => s.done) || this.watch.arrivals().length > 0;
		for (const win of appWindows(this.plugin.app)) {
			let btn = this.buttons.get(win);
			if (!btn || !btn.isConnected) {
				// Obsidian's own minimize / maximize / close buttons. Without them (a native
				// frame, macOS) there is no button; the command still opens the list.
				const holder = win.document.querySelector(".titlebar-button-container.mod-right");
				if (!holder) continue;
				btn = win.document.createElement("div");
				btn.className = "titlebar-button vd-sw-btn";
				btn.setAttribute("aria-label", "Switch seat, note or window");
				setIcon(btn, "layout-grid");
				btn.addEventListener("click", () => this.toggle());
				holder.prepend(btn);
				win.document.body.classList.add(BODY_CLASS);   // widens the title bar's reserved space
				this.buttons.set(win, btn);
			}
			btn.classList.toggle("has-waiting", waiting);
		}
		for (const win of [...this.buttons.keys()]) {
			if (win.closed) this.buttons.delete(win);
		}
	}
}

class SwitcherModal extends Modal {
	private inputEl: HTMLInputElement;
	private barEl: HTMLElement;
	/** The grouping choice is a radio group: one tab stop, arrow keys inside it. */
	private chips = new Map<GroupMode, HTMLButtonElement>();
	private regroupHint: HTMLElement;
	private headEl: HTMLElement;
	private listEl: HTMLElement;
	private rows: Row[] = [];
	private shown: Row[] = [];
	private rowEls: HTMLElement[] = [];
	private selected = 0;
	private routing: Arrival | null = null;
	/** The window the list opened in. */
	private host: Window = window;
	private returnFocus: Element | null = null;
	private left = false;

	constructor(private plugin: DashboardPlugin, private watch: SeatWatch, private onClosed: () => void) {
		super(plugin.app);
		this.modalEl.addClass("vd-sw");
		this.inputEl = this.contentEl.createEl("input", { cls: "vd-sw-input", attr: { type: "text", placeholder: "Jump to a seat, note or arrival", spellcheck: "false" } });
		this.barEl = this.contentEl.createDiv({ cls: "vd-sw-bar", attr: { role: "radiogroup", "aria-label": "Group by" } });
		this.barEl.createSpan({ cls: "vd-sw-bar-label", text: "Group by" });
		GROUP_MODES.forEach((m, i) => {
			const chip = this.barEl.createEl("button", { cls: "vd-sw-mode", text: m.label, attr: { type: "button", role: "radio" } });
			// A mouse click hands the keyboard back to the input; a key press stays on the chip.
			chip.addEventListener("click", ev => this.setMode(m.mode, ev.detail === 0));
			chip.addEventListener("keydown", ev => {
				const step = ev.key === "ArrowRight" ? 1 : ev.key === "ArrowLeft" ? -1 : 0;
				if (step === 0) return;
				ev.preventDefault();
				this.setMode(GROUP_MODES[(i + step + GROUP_MODES.length) % GROUP_MODES.length].mode, true);
			});
			this.chips.set(m.mode, chip);
		});
		this.headEl = this.contentEl.createDiv({ cls: "vd-sw-head vd-sw-private" });
		this.listEl = this.contentEl.createDiv({ cls: "vd-sw-list" });
		const hintEl = this.contentEl.createDiv({ cls: "vd-sw-hint" });
		const hint = (keys: string[], does: string): HTMLElement => {
			const item = hintEl.createSpan({ cls: "vd-sw-hint-item" });
			for (const key of keys) item.createEl("kbd", { cls: "vd-sw-key", text: key });
			item.createSpan({ text: does });
			return item;
		};
		hint(["↑", "↓"], "to move");
		hint(["Enter"], "to go");
		this.regroupHint = hint(["Tab"], "to regroup");
		hint(["Esc"], "to close");
		this.inputEl.addEventListener("input", () => { this.selected = 0; this.paint(); });
		this.scope.register([], "ArrowDown", () => { this.select(this.selected + 1); return false; });
		this.scope.register([], "ArrowUp", () => { this.select(this.selected - 1); return false; });
		// On a grouping chip, Enter presses the chip.
		this.scope.register([], "Enter", () => { if (this.onChip()) return; this.choose(this.shown[this.selected]); return false; });
		this.scope.register([], "Tab", () => { if (this.onChip()) this.inputEl.focus(); else this.nextMode(); return false; });
		// Shift+Tab moves between the input and the grouping chips.
		this.scope.register(["Shift"], "Tab", () => {
			if (this.onChip() || this.routing) this.inputEl.focus();
			else this.chips.get(this.plugin.settings.switcherGroup)?.focus();
			return false;
		});
	}

	private onChip(): boolean {
		return this.barEl.contains(this.barEl.ownerDocument.activeElement);
	}

	onOpen(): void {
		const doc = this.containerEl.ownerDocument;
		this.host = doc.defaultView ?? window;
		this.returnFocus = doc.activeElement;
		// The privacy veil (workspace-shell, for screen sharing) hides free text; the class
		// lives on the main window's body.
		this.containerEl.toggleClass("is-veiled", document.body.classList.contains("privacy-veil"));
		this.load();
		this.selected = Math.max(0, this.rows.findIndex(r => !r.here && r.kind !== "arrival"));
		this.paint();
	}

	onClose(): void {
		this.onClosed();
		const el = this.returnFocus;
		if (!this.left && el && el.isConnected && "focus" in el && typeof el.focus === "function") el.focus();
	}

	// ---------------------------------------------------------------- rows

	private load(): void {
		this.rows = this.routing ? this.routingRows(this.routing) : this.homeRows();
	}

	private homeRows(): Row[] {
		const app = this.plugin.app;
		const info = sessionInfo(this.plugin.remoteHost().claudeDir);
		const rows: Row[] = [];
		for (const a of this.watch.arrivals()) {
			rows.push({ kind: "arrival", title: a.title || a.id, sub: a.source, lane: "", window: "", here: false, mark: "", keepOpen: true, run: () => this.route(a) });
		}
		for (const seat of this.watch.seats()) {
			rows.push({ ...this.seatRow(seat, info), run: () => jumpTo(app, seat.leaf) });
		}
		app.workspace.iterateAllLeaves(leaf => {
			const root = leaf.getRoot();
			if (root === app.workspace.leftSplit || root === app.workspace.rightSplit) return;
			const type = leaf.view.getViewType();
			if (type === WS_VIEW || type === "empty") return;
			// A tab that has not been opened since startup has no view yet; its file is in its state.
			const state = leaf.getViewState().state;
			const path = state && typeof state.file === "string" ? state.file : "";
			rows.push({
				kind: "note", title: leaf.getDisplayText(), sub: path.split("/").slice(0, -1).join("/"), lane: laneOfPath(path),
				window: this.windowLabel(leaf), here: this.showingHere(leaf), mark: "", run: () => jumpTo(app, leaf),
			});
		});
		const action = (title: string, mode: LayoutMode): Row => ({
			kind: "action", group: "Arrange windows on this screen", title, sub: "", lane: "", window: "", here: false, mark: "", run: () => this.arrange(mode),
		});
		rows.push(action("This window large, the rest stacked beside it", "focus"), action("Every window an equal column", "even"));
		return rows;
	}

	private seatRow(seat: DeskSeat, info: Map<number, SessionInfo>): Omit<Row, "run"> {
		const meta = seat.num === null ? undefined : info.get(seat.num);
		return {
			kind: "seat", title: seat.num === null ? "seat" : `s${seat.num}`, sub: meta?.focus ?? "", lane: meta?.lane ?? "",
			window: this.windowLabel(seat.leaf), here: this.showingHere(seat.leaf), mark: seat.done ? "done" : seat.status ?? "",
		};
	}

	/** What can be done with one arrival: hand it to a seat, close it, park it. */
	private routingRows(a: Arrival): Row[] {
		const info = sessionInfo(this.plugin.remoteHost().claudeDir);
		const rows: Row[] = this.watch.seats().map(seat => ({
			...this.seatRow(seat, info), group: "Hand it to a seat", keepOpen: true, run: () => this.handOver(a, seat),
		}));
		const other = (title: string, sub: string, run: () => void): Row => ({
			kind: "action", group: "Or", title, sub, lane: "", window: "", here: false, mark: "", keepOpen: true, run,
		});
		rows.push(
			other("Done", "Take it off the list", () => settleArrival(this.plugin, a, "done", () => this.route(null))),
			other("Later", "Park it; it stops counting", () => settleArrival(this.plugin, a, "later", () => this.route(null))),
			other("Back", "", () => this.route(null)),
		);
		return rows;
	}

	private windowLabel(leaf: WorkspaceLeaf): string {
		const doc = leaf.view.containerEl.ownerDocument;
		return doc === document ? "Main window" : `${doc.title.split(" - ")[0]} window`;
	}

	private showingHere(leaf: WorkspaceLeaf): boolean {
		const el = leaf.view.containerEl;
		return el.ownerDocument.defaultView === this.host && el.offsetParent !== null;
	}

	// ---------------------------------------------------------------- paint

	private paint(): void {
		const mode = this.plugin.settings.switcherGroup;
		const groups = groupRows(this.rows.filter(r => matches(r, this.inputEl.value)), mode);
		this.shown = groups.reduce<Row[]>((all, g) => all.concat(g.rows), []);
		this.selected = Math.min(this.selected, Math.max(0, this.shown.length - 1));

		this.headEl.setText(this.routing ? this.routing.title || this.routing.id : "");
		this.headEl.toggle(this.routing !== null);
		this.barEl.toggle(this.routing === null);
		this.regroupHint.toggle(this.routing === null);
		for (const [m, chip] of this.chips) {
			chip.toggleClass("is-active", m === mode);
			chip.setAttr("aria-checked", String(m === mode));
			chip.tabIndex = m === mode ? 0 : -1;
		}

		this.listEl.empty();
		this.rowEls = [];
		if (this.shown.length === 0) this.listEl.createDiv({ cls: "vd-sw-empty", text: "Nothing matches" });
		for (const g of groups) {
			// Project names are client names; the other group names are fixed words.
			this.listEl.createDiv({ cls: this.routing === null && mode === "project" ? "vd-sw-group vd-sw-private" : "vd-sw-group", text: g.name });
			for (const row of g.rows) {
				const i = this.rowEls.length;
				const el = this.listEl.createDiv({ cls: "vd-sw-row" });
				if (row.kind === "seat") el.createSpan({ cls: `vd-sw-dot is-${row.mark || "idle"}` });
				el.createSpan({ cls: row.kind === "seat" ? "vd-sw-title" : "vd-sw-title vd-sw-private", text: row.title });
				el.createSpan({ cls: "vd-sw-sub vd-sw-private", text: row.sub });
				const aux = row.here ? "here" : row.mark === "done" ? "finished" : row.mark === "busy" ? "working" : "";
				if (aux) el.createSpan({ cls: `vd-sw-aux is-${row.here ? "here" : row.mark}`, text: aux });
				el.addEventListener("click", () => this.choose(row));
				el.addEventListener("mousemove", () => { if (this.selected !== i) this.select(i); });
				this.rowEls.push(el);
			}
		}
		this.select(this.selected);
	}

	private select(i: number): void {
		if (this.rowEls.length === 0) return;
		this.selected = (i + this.rowEls.length) % this.rowEls.length;
		this.rowEls.forEach((el, n) => el.toggleClass("is-selected", n === this.selected));
		this.rowEls[this.selected].scrollIntoView({ block: "nearest" });
	}

	private nextMode(): void {
		if (this.routing) return;
		const at = GROUP_MODES.findIndex(m => m.mode === this.plugin.settings.switcherGroup);
		this.setMode(GROUP_MODES[(at + 1) % GROUP_MODES.length].mode);
	}

	private setMode(mode: GroupMode, stayOnChip = false): void {
		this.plugin.settings.switcherGroup = mode;
		void this.plugin.saveData(this.plugin.settings);   // not saveSettings(): that re-renders every dashboard
		this.selected = 0;
		this.paint();
		if (stayOnChip) this.chips.get(mode)?.focus();
		else this.inputEl.focus();
	}

	// ---------------------------------------------------------------- actions

	private choose(row: Row | undefined): void {
		if (!row) return;
		if (!row.keepOpen) this.leave();
		row.run();
	}

	/** Close without handing focus back to where it was: the row is taking it somewhere. */
	private leave(): void {
		this.left = true;
		this.close();
	}

	private route(a: Arrival | null): void {
		this.routing = a;
		this.inputEl.value = "";
		this.selected = 0;
		this.load();
		this.paint();
		this.inputEl.focus();
	}

	/** Type the arrival's line into the seat's input, without Enter, and go there. */
	private handOver(a: Arrival, seat: DeskSeat): void {
		const sent = typeToSeat(this.plugin.app, seat, arrivalLine(a));
		if (!sent.ok) { new Notice(`Not handed over: ${sent.why}`); return; }
		this.leave();
	}

	/** Lay out the windows on this window's screen: this one first, the rest left to right.
	 *  Minimized windows and windows on another screen stay where they are. */
	private arrange(mode: LayoutMode): void {
		const first = electronWindowOf(this.host);
		if (!first) return;
		const area = remote.screen.getDisplayMatching(first.getBounds()).workArea;
		const rest = appWindows(this.plugin.app)
			.filter(win => win !== this.host)
			.map(electronWindowOf)
			.filter((ew): ew is NonNullable<typeof ew> => {
				if (!ew || ew.isMinimized()) return false;
				const on = remote.screen.getDisplayMatching(ew.getBounds()).workArea;
				return on.x === area.x && on.y === area.y && on.width === area.width && on.height === area.height;
			})
			.sort((a, b) => a.getBounds().x - b.getBounds().x || a.getBounds().y - b.getBounds().y);
		const wins = [first, ...rest];
		layoutRects(area, wins.length, mode).forEach((rect, i) => {
			if (wins[i].isMaximized()) wins[i].unmaximize();
			wins[i].setBounds(rect);
		});
	}
}
