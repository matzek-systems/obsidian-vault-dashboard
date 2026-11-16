import { App, WorkspaceLeaf } from "obsidian";
import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import { homedir } from "os";
import { WS_VIEW } from "./seat-send";

/** Taskbar (Windows): one button per seat window, and a notification count on the home button.
 *
 *  A seat in its own pop-out window leaves the Obsidian taskbar group and gets its own button:
 *  a tile with the last two digits of its session number ("31" for session 1131). When that seat
 *  finishes a turn and nobody has looked at it, the tile carries a green dot. Nothing flashes.
 *
 *  The main window keeps the Obsidian icon. It is the home button: its overlay shows how many
 *  seats are finished and unseen, wherever they are open.
 *
 *  "Finished" is the seat file's status going busy -> idle (the harness writes one file per
 *  running seat). "Looked at" is the seat's window having focus with its tab showing; a seat
 *  that goes busy again is also cleared. Seats that were already idle when the plugin loaded
 *  are old news and never mark. Only seats open on the desk count. */

const POLL_MS = 2000;
const REGISTRY_REREAD_MS = 30000;
const HOME_COLOR = "#d97706";
const SEAT_COLOR = "#6c4fd8";
const DONE_COLOR = "#3ddc84";
/** Obsidian's taskbar identity on Windows (its installer's app id). A window given any other
 *  id leaves the Obsidian group; giving this one back returns it. */
const OBSIDIAN_APP_ID = "md.obsidian";

type Status = "busy" | "idle";

/** The slice of Electron's BrowserWindow this module uses. */
interface ElectronWindow {
	setOverlayIcon(image: unknown, description: string): void;
	setIcon(image: unknown): void;
	setAppDetails(details: { appId: string }): void;
	isDestroyed(): boolean;
}

interface ElectronRemote {
	nativeImage: { createFromDataURL(url: string): unknown };
	app: { getFileIcon(path: string, options: { size: "large" }): Promise<unknown> };
}

// Electron is not in this project's typings; these members are all this module uses.
const electron = require("electron") as { remote: ElectronRemote };

/** Obsidian attaches each window's BrowserWindow as `electronWindow`; its typings do not declare it. */
function electronWindowOf(win: unknown): ElectronWindow | null {
	if (!win || typeof win !== "object" || !("electronWindow" in win)) return null;
	const ew = win.electronWindow;
	if (!ew || typeof ew !== "object" || !("setOverlayIcon" in ew) || !("setAppDetails" in ew)) return null;
	// The methods are present; Electron's own types are not in this project.
	const typed = ew as ElectronWindow;
	return typed;
}

export class TaskbarBadge {
	private timer: number | null = null;
	private status = new Map<string, Status>();
	private waiting = new Map<string, number>();      // session uuid -> when its turn ended
	private nums = new Map<string, number>();         // session uuid -> session number
	private registryReadAt = 0;
	private homeShown = "";
	private styled = new Map<ElectronWindow, string>();   // seat windows with their own button -> what it shows
	private appIcon: unknown = null;                  // Obsidian's own icon, to give a window back

	constructor(private app: App, private registryPath: () => string) {}

	start(): void {
		if (this.timer !== null || process.platform !== "win32") return;
		void electron.remote.app.getFileIcon(process.execPath, { size: "large" }).then(icon => { this.appIcon = icon; });
		this.paintHome(null, "");                       // drop any overlay a previous load left behind
		this.tick();
		this.timer = window.setInterval(() => this.tick(), POLL_MS);
	}

	stop(): void {
		if (this.timer !== null) window.clearInterval(this.timer);
		this.timer = null;
		this.status.clear();
		this.waiting.clear();
		this.homeShown = "";
		this.paintHome(null, "");
		for (const ew of [...this.styled.keys()]) this.giveBack(ew);
	}

	private tick(): void {
		try {
			const desk = this.deskSeats();
			const now = this.seatStatus();
			for (const [uuid, leaf] of desk) {
				const cur = now.get(uuid);
				if (!cur) continue;
				const prev = this.status.get(uuid);
				this.status.set(uuid, cur);
				if (cur === "busy") this.waiting.delete(uuid);   // answered, here or from the phone
				else if (prev === "busy" && !this.lookingAt(leaf)) this.waiting.set(uuid, Date.now());
			}
			for (const uuid of [...this.waiting.keys()]) {
				const leaf = desk.get(uuid);
				if (!leaf || this.lookingAt(leaf)) this.waiting.delete(uuid);
			}
			this.renderHome();
			this.renderSeatButtons(desk);
		} catch (e) {
			console.error("vault-dashboard taskbar:", e);
		}
	}

	/** Seats open on the desk, by session uuid. workspace-shell's view carries its
	 *  PaneController as `pane`, with the session id on it. */
	private deskSeats(): Map<string, WorkspaceLeaf> {
		const out = new Map<string, WorkspaceLeaf>();
		for (const leaf of this.app.workspace.getLeavesOfType(WS_VIEW)) {
			const view = leaf.view;
			if (!("pane" in view)) continue;
			const pane = view.pane;
			if (!pane || typeof pane !== "object" || !("sessionUuid" in pane)) continue;
			if (typeof pane.sessionUuid === "string" && pane.sessionUuid) out.set(pane.sessionUuid, leaf);
		}
		return out;
	}

	/** Current status per session uuid. A crashed seat can leave an older file for the same
	 *  session behind; the most recently written file is the live one. */
	private seatStatus(): Map<string, Status> {
		const home = homedir().replace(/\\/g, "/");
		const best = new Map<string, { status: Status; mtime: number }>();
		for (const dir of [`${home}/.omp/vault-seats`, `${home}/.claude/sessions`]) {
			if (!existsSync(dir)) continue;
			for (const name of readdirSync(dir)) {
				if (!name.endsWith(".json")) continue;
				try {
					const file = `${dir}/${name}`;
					const seat: unknown = JSON.parse(readFileSync(file, "utf8"));
					if (!seat || typeof seat !== "object" || !("sessionId" in seat) || !("status" in seat)) continue;
					const { sessionId, status } = seat;
					if (typeof sessionId !== "string" || (status !== "busy" && status !== "idle")) continue;
					const mtime = statSync(file).mtimeMs;
					const had = best.get(sessionId);
					if (!had || mtime > had.mtime) best.set(sessionId, { status, mtime });
				} catch { /* a file mid-rewrite: read it on the next tick */ }
			}
		}
		const out = new Map<string, Status>();
		for (const [uuid, v] of best) out.set(uuid, v.status);
		return out;
	}

	private lookingAt(leaf: WorkspaceLeaf): boolean {
		const el = leaf.view.containerEl;
		return el.ownerDocument.hasFocus() && el.offsetParent !== null;
	}

	private sessionNumber(uuid: string): number | null {
		const hit = this.nums.get(uuid);
		if (hit !== undefined) return hit;
		if (Date.now() - this.registryReadAt < REGISTRY_REREAD_MS) return null;
		this.registryReadAt = Date.now();
		try {
			const reg: unknown = JSON.parse(readFileSync(this.registryPath(), "utf8"));
			const sessions = reg && typeof reg === "object" && "sessions" in reg ? reg.sessions : null;
			if (sessions && typeof sessions === "object") {
				for (const [num, row] of Object.entries(sessions)) {
					if (!/^\d+$/.test(num) || !row || typeof row !== "object" || !("uuid" in row)) continue;
					if (typeof row.uuid === "string") this.nums.set(row.uuid, Number(num));
				}
			}
		} catch { /* no registry in this vault: seats keep the shared Obsidian button */ }
		return this.nums.get(uuid) ?? null;
	}

	/** The home button: how many seats are finished and unseen. */
	private renderHome(): void {
		const uuids = [...this.waiting.entries()].sort((a, b) => b[1] - a[1]).map(([u]) => u);
		if (uuids.length === 0) {
			if (this.homeShown !== "") this.paintHome(null, "");
			this.homeShown = "";
			return;
		}
		const named = uuids.map(u => this.sessionNumber(u) ?? "a seat").join(", ");
		const desc = uuids.length === 1 ? `Done: ${named}` : `${uuids.length} seats are done: ${named}`;
		if (desc === this.homeShown) return;
		this.homeShown = desc;
		this.paintHome(this.tile(64, uuids.length > 9 ? "9+" : String(uuids.length), HOME_COLOR, false), desc);
	}

	/** The overlay goes on the main window only: pop-outs without a seat share its button. */
	private paintHome(image: unknown, desc: string): void {
		electronWindowOf(window)?.setOverlayIcon(image, desc);
	}

	/** Every pop-out window that holds a seat gets its own taskbar button. Seats that sit as
	 *  tabs in the main window stay under the home button. */
	private renderSeatButtons(desk: Map<string, WorkspaceLeaf>): void {
		if (this.appIcon === null) return;              // nothing to give a window back with yet
		const want = new Map<ElectronWindow, { num: number; visible: boolean; done: boolean }>();
		for (const [uuid, leaf] of desk) {
			const el = leaf.view.containerEl;
			const win = el.ownerDocument.defaultView;
			if (!win || win === window) continue;
			const ew = electronWindowOf(win);
			const num = this.sessionNumber(uuid);
			if (!ew || num === null) continue;
			const visible = el.offsetParent !== null;
			const had = want.get(ew);
			const done = this.waiting.has(uuid) || (had?.done ?? false);
			// A window with several seats is named for the one showing; the dot covers all of them.
			if (!had || (visible && !had.visible)) want.set(ew, { num, visible, done });
			else had.done = done;
		}
		for (const [ew, seat] of want) {
			const key = `${seat.num}|${seat.done}`;
			if (this.styled.get(ew) === key) continue;
			ew.setAppDetails({ appId: `${OBSIDIAN_APP_ID}.seat.${seat.num}` });
			ew.setIcon(this.tile(256, String(seat.num % 100).padStart(2, "0"), SEAT_COLOR, seat.done));
			this.styled.set(ew, key);
		}
		for (const ew of [...this.styled.keys()]) {
			if (!want.has(ew)) this.giveBack(ew);
		}
	}

	/** Return a window to the Obsidian group with Obsidian's icon. */
	private giveBack(ew: ElectronWindow): void {
		this.styled.delete(ew);
		if (ew.isDestroyed()) return;
		if (this.appIcon !== null) ew.setIcon(this.appIcon);
		ew.setAppDetails({ appId: OBSIDIAN_APP_ID });
	}

	/** A rounded tile with a short label; `done` adds the green dot under the label. */
	private tile(size: number, label: string, color: string, done: boolean): unknown {
		const c = document.createElement("canvas");
		c.width = size; c.height = size;
		const g = c.getContext("2d");
		if (!g) return null;
		const u = size / 64;
		g.fillStyle = color;
		g.beginPath(); g.roundRect(0, 0, size, size, 14 * u); g.fill();
		g.fillStyle = "#fff";
		g.font = `bold ${(label.length > 1 ? 40 : 52) * u}px "Segoe UI", sans-serif`;
		g.textAlign = "center"; g.textBaseline = "middle";
		g.fillText(label, size / 2, (done ? 27 : 35) * u);
		if (done) {
			g.fillStyle = DONE_COLOR;
			g.beginPath(); g.arc(size / 2, 53 * u, 7 * u, 0, Math.PI * 2); g.fill();
		}
		return electron.remote.nativeImage.createFromDataURL(c.toDataURL("image/png"));
	}
}
