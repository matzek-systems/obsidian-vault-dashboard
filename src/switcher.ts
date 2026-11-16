import { Modal, Notice, WorkspaceLeaf, setIcon } from "obsidian";
import { execFile } from "child_process";
import { readFileSync } from "fs";
import type DashboardPlugin from "./main";
import { Arrival, DeskSeat, SeatWatch } from "./seat-watch";
import { appWindows, electronWindowOf, remote } from "./electron-window";
import { LayoutMode, layoutRects } from "./switcher-layout";
import { GROUP_MODES, Row, groupRows, laneOfPath, matches } from "./switcher-model";
import { WS_VIEW, listSeats, typeInto } from "./seat-send";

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

interface SessionInfo { lane: string; focus: string }

class SwitcherModal extends Modal {
	private inputEl: HTMLInputElement;
	private barEl: HTMLElement;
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
		this.barEl = this.contentEl.createDiv({ cls: "vd-sw-bar" });
		this.headEl = this.contentEl.createDiv({ cls: "vd-sw-head vd-sw-private" });
		this.listEl = this.contentEl.createDiv({ cls: "vd-sw-list" });
		this.contentEl.createDiv({ cls: "vd-sw-hint", text: "↑ ↓ move   Enter go   Tab regroup   Esc close" });
		this.inputEl.addEventListener("input", () => { this.selected = 0; this.paint(); });
		this.scope.register([], "ArrowDown", () => { this.select(this.selected + 1); return false; });
		this.scope.register([], "ArrowUp", () => { this.select(this.selected - 1); return false; });
		this.scope.register([], "Enter", () => { this.choose(this.shown[this.selected]); return false; });
		this.scope.register([], "Tab", () => { this.nextMode(); return false; });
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
		const info = this.sessionInfo();
		const rows: Row[] = [];
		for (const a of this.watch.arrivals()) {
			rows.push({ kind: "arrival", title: a.title || a.id, sub: a.source, lane: "", window: "", here: false, mark: "", keepOpen: true, run: () => this.route(a) });
		}
		for (const seat of this.watch.seats()) {
			rows.push({ ...this.seatRow(seat, info), run: () => this.jump(seat.leaf) });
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
				window: this.windowLabel(leaf), here: this.showingHere(leaf), mark: "", run: () => this.jump(leaf),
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
		const info = this.sessionInfo();
		const rows: Row[] = this.watch.seats().map(seat => ({
			...this.seatRow(seat, info), group: "Hand it to a seat", keepOpen: true, run: () => this.handOver(a, seat),
		}));
		const other = (title: string, sub: string, run: () => void): Row => ({
			kind: "action", group: "Or", title, sub, lane: "", window: "", here: false, mark: "", keepOpen: true, run,
		});
		rows.push(
			other("Done", "Take it off the list", () => this.settle(a, "done")),
			other("Later", "Park it; it stops counting", () => this.settle(a, "later")),
			other("Back", "", () => this.route(null)),
		);
		return rows;
	}

	/** Lane and focus per open session, from the dashboard's data file. No file: seats show bare. */
	private sessionInfo(): Map<number, SessionInfo> {
		const out = new Map<number, SessionInfo>();
		try {
			const file = `${this.plugin.remoteHost().claudeDir}/System Operations/state/dashboard-data.json`;
			const data: unknown = JSON.parse(readFileSync(file, "utf8"));
			if (!data || typeof data !== "object" || !("sessions" in data) || !Array.isArray(data.sessions)) return out;
			const sessions: unknown[] = data.sessions;
			for (const s of sessions) {
				if (!s || typeof s !== "object" || !("n" in s) || typeof s.n !== "number") continue;
				out.set(s.n, {
					lane: "lane" in s && typeof s.lane === "string" ? s.lane : "",
					focus: "focus" in s && typeof s.focus === "string" ? s.focus : "",
				});
			}
		} catch { /* not generated yet in this vault */ }
		return out;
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
		this.barEl.empty();
		this.barEl.toggle(this.routing === null);
		this.barEl.createSpan({ text: "Group by" });
		for (const m of GROUP_MODES) {
			const chip = this.barEl.createSpan({ cls: "vd-sw-mode", text: m.label });
			chip.toggleClass("is-active", m.mode === mode);
			chip.addEventListener("click", () => this.setMode(m.mode));
		}

		this.listEl.empty();
		this.rowEls = [];
		if (this.shown.length === 0) this.listEl.createDiv({ cls: "vd-sw-empty", text: "Nothing matches." });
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

	private setMode(mode: typeof GROUP_MODES[number]["mode"]): void {
		this.plugin.settings.switcherGroup = mode;
		void this.plugin.saveData(this.plugin.settings);   // not saveSettings(): that re-renders every dashboard
		this.selected = 0;
		this.paint();
		this.inputEl.focus();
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

	private jump(leaf: WorkspaceLeaf): void {
		const workspace = this.plugin.app.workspace;
		void workspace.revealLeaf(leaf);
		const ew = electronWindowOf(leaf.view.containerEl.ownerDocument.defaultView);
		if (ew) {
			if (ew.isMinimized()) ew.restore();
			ew.focus();
		}
		workspace.setActiveLeaf(leaf, { focus: true });
		// A seat's terminal takes the keyboard only when its PaneController is told to.
		const view = leaf.view;
		if (!("pane" in view)) return;
		const pane = view.pane;
		if (!pane || typeof pane !== "object" || !("focus" in pane) || typeof pane.focus !== "function") return;
		try { pane.focus(); } catch { /* no terminal in the seat yet */ }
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
		const app = this.plugin.app;
		const target = listSeats(app).find(t => t.leaf === seat.leaf);
		const line = `Arrival ${a.id} from ${a.source}: ${a.title}.${a.open ? ` Read it with: ${a.open}` : ""} When it is handled, run: python tools/arrivals.py done --id ${a.id}`;
		const sent = target ? typeInto(app, target, line) : { ok: false, why: "the seat closed" };
		if (!sent.ok) { new Notice(`Not handed over: ${sent.why}`); return; }
		this.leave();
	}

	private settle(a: Arrival, verb: "done" | "later"): void {
		const host = this.plugin.remoteHost();
		execFile(host.pythonCmd, [`${host.claudeDir}/tools/arrivals.py`, verb, "--id", a.id], { cwd: host.claudeDir, windowsHide: true, timeout: 30_000 }, err => {
			if (err) new Notice(`Arrival not marked ${verb}: ${err.message.slice(0, 120)}`);
			this.route(null);
		});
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
