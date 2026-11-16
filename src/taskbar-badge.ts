import { App, WorkspaceLeaf } from "obsidian";
import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import { homedir } from "os";
import { WS_VIEW } from "./seat-send";

/** Taskbar badge (Windows): marks the Obsidian taskbar button when a seat on the desk has
 *  finished a turn and nobody has looked at it yet.
 *
 *  One seat waiting shows the last two digits of its session number ("31" for session 1131).
 *  Several waiting show how many, in a second colour. The window holding the finished seat
 *  also flashes when it is not the focused window.
 *
 *  "Finished" is the seat file's status going busy -> idle (the harness writes one file per
 *  running seat). "Looked at" is the seat's window having focus with its tab showing; a seat
 *  that goes busy again is also cleared. Seats that were already idle when the plugin loaded
 *  are old news and never badge. Only seats open on the desk count. */

const POLL_MS = 2000;
const REGISTRY_REREAD_MS = 30000;
const ONE_COLOR = "#2a76c6";
const MANY_COLOR = "#d97706";

type Status = "busy" | "idle";

/** The slice of Electron's BrowserWindow the badge uses. */
interface ElectronWindow {
	setOverlayIcon(image: unknown, description: string): void;
	flashFrame(on: boolean): void;
}

/** Obsidian attaches each window's BrowserWindow as `electronWindow`; its typings do not declare it. */
function electronWindowOf(win: unknown): ElectronWindow | null {
	if (!win || typeof win !== "object" || !("electronWindow" in win)) return null;
	const ew = win.electronWindow;
	if (!ew || typeof ew !== "object" || !("setOverlayIcon" in ew) || !("flashFrame" in ew)) return null;
	// Both methods are present; Electron's own types are not in this project.
	const typed = ew as ElectronWindow;
	return typed;
}

export class TaskbarBadge {
	private timer: number | null = null;
	private status = new Map<string, Status>();
	private waiting = new Map<string, number>();      // session uuid -> when its turn ended
	private nums = new Map<string, number>();         // session uuid -> session number
	private registryReadAt = 0;
	private shown = "";

	constructor(private app: App, private registryPath: () => string, private flash: () => boolean) {}

	start(): void {
		if (this.timer !== null || process.platform !== "win32") return;
		this.paint(null, "");                           // drop any overlay a previous load left behind
		this.tick();
		this.timer = window.setInterval(() => this.tick(), POLL_MS);
	}

	stop(): void {
		if (this.timer !== null) window.clearInterval(this.timer);
		this.timer = null;
		this.status.clear();
		this.waiting.clear();
		this.shown = "";
		for (const w of this.windows()) w.flashFrame(false);
		this.paint(null, "");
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
				if (cur === "busy") {
					// Answered from somewhere else (the phone): no longer waiting.
					if (this.waiting.delete(uuid)) electronWindowOf(leaf.view.containerEl.ownerDocument.defaultView)?.flashFrame(false);
					continue;
				}
				if (prev === "busy" && !this.lookingAt(leaf)) {
					this.waiting.set(uuid, Date.now());
					if (this.flash()) electronWindowOf(leaf.view.containerEl.ownerDocument.defaultView)?.flashFrame(true);
				}
			}
			for (const uuid of [...this.waiting.keys()]) {
				const leaf = desk.get(uuid);
				if (leaf && !this.lookingAt(leaf)) continue;
				this.waiting.delete(uuid);
				if (leaf) electronWindowOf(leaf.view.containerEl.ownerDocument.defaultView)?.flashFrame(false);
			}
			this.render();
		} catch (e) {
			console.error("vault-dashboard taskbar badge:", e);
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

	/** Main window plus every pop-out: the taskbar groups them under one button.
	 *  `workspace.floatingSplit.children[].win` holds the pop-outs; Obsidian's typings do not declare it. */
	private windows(): ElectronWindow[] {
		const candidates: unknown[] = [window];
		const workspace = this.app.workspace;
		if ("floatingSplit" in workspace) {
			const split = workspace.floatingSplit;
			if (split && typeof split === "object" && "children" in split && Array.isArray(split.children)) {
				const children: unknown[] = split.children;
				for (const child of children) {
					if (child && typeof child === "object" && "win" in child) candidates.push(child.win);
				}
			}
		}
		return candidates.map(electronWindowOf).filter((w): w is ElectronWindow => w !== null);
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
		} catch { /* no registry in this vault: the badge falls back to a dot */ }
		return this.nums.get(uuid) ?? null;
	}

	private render(): void {
		const uuids = [...this.waiting.entries()].sort((a, b) => b[1] - a[1]).map(([u]) => u);
		if (uuids.length === 0) {
			if (this.shown !== "") this.paint(null, "");
			this.shown = "";
			return;
		}
		const numbers = uuids.map(u => this.sessionNumber(u));
		let label: string, color: string, desc: string;
		if (uuids.length === 1) {
			const n = numbers[0];
			label = n === null ? "\u2022" : String(n % 100).padStart(2, "0");
			color = ONE_COLOR;
			desc = n === null ? "A seat is done" : `Seat ${n} is done`;
		} else {
			label = uuids.length > 9 ? "9+" : String(uuids.length);
			color = MANY_COLOR;
			desc = `${uuids.length} seats are done: ${numbers.map(n => n ?? "a seat").join(", ")}`;
		}
		const key = `${label}|${color}|${desc}|${this.windows().length}`;
		if (key === this.shown) return;
		this.shown = key;

		const c = document.createElement("canvas");
		c.width = 64; c.height = 64;
		const g = c.getContext("2d");
		if (!g) return;
		g.fillStyle = color;
		g.beginPath(); g.roundRect(0, 0, 64, 64, 14); g.fill();
		g.fillStyle = "#fff";
		g.font = `bold ${label.length > 1 ? 44 : 52}px "Segoe UI", sans-serif`;
		g.textAlign = "center"; g.textBaseline = "middle";
		g.fillText(label, 32, 35);
		// Electron is not in this project's typings; only nativeImage is used.
		const electron = require("electron") as { remote: { nativeImage: { createFromDataURL(url: string): unknown } } };
		this.paint(electron.remote.nativeImage.createFromDataURL(c.toDataURL("image/png")), desc);
	}

	private paint(image: unknown, desc: string): void {
		for (const w of this.windows()) w.setOverlayIcon(image, desc);
	}
}
