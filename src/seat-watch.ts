import { App, WorkspaceLeaf } from "obsidian";
import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import { homedir } from "os";
import { WS_VIEW } from "./seat-send";

/** Seat watch: the one place that knows which seats are open on the desk, whether each is
 *  busy, which finished a turn nobody has looked at, and which arrivals nobody has opened.
 *  The taskbar and the switcher both read it.
 *
 *  "Finished" is the seat file's status going busy -> idle (the harness writes one file per
 *  running seat). "Looked at" is the seat's window having focus with its tab showing; a seat
 *  that goes busy again is also cleared. Seats that were already idle when the plugin loaded
 *  are old news and never mark. It reads status files only, never what a seat shows. */

const POLL_MS = 2000;
const REGISTRY_REREAD_MS = 30000;

export type SeatStatus = "busy" | "idle";

export interface DeskSeat {
	uuid: string;
	/** Session number; null until the registry has a row for the seat. */
	num: number | null;
	/** null when the seat has no status file. */
	status: SeatStatus | null;
	/** Finished a turn and not looked at since. */
	done: boolean;
	leaf: WorkspaceLeaf;
}

/** `open` is the command that reads the arrival; "" when it has none. */
export interface Arrival { id: string; source: string; title: string; open: string }

export class SeatWatch {
	private timer: number | null = null;
	private status = new Map<string, SeatStatus>();
	private waiting = new Map<string, number>();      // session uuid -> when its turn ended
	private nums = new Map<string, number>();         // session uuid -> session number
	private registryReadAt = 0;
	private listeners = new Set<() => void>();

	constructor(private app: App, private registryPath: () => string, private arrivalsPath: () => string) {}

	start(): void {
		if (this.timer !== null) return;
		this.tick();
		this.timer = window.setInterval(() => this.tick(), POLL_MS);
	}

	stop(): void {
		if (this.timer !== null) window.clearInterval(this.timer);
		this.timer = null;
		this.status.clear();
		this.waiting.clear();
	}

	/** Run `fn` after every poll. Returns the function that removes it. */
	onTick(fn: () => void): () => void {
		this.listeners.add(fn);
		return () => { this.listeners.delete(fn); };
	}

	/** Seats open on the desk, lowest session number first. */
	seats(): DeskSeat[] {
		return [...this.deskSeats()]
			.map(([uuid, leaf]) => ({
				uuid, leaf, num: this.sessionNumber(uuid),
				status: this.status.get(uuid) ?? null, done: this.waiting.has(uuid),
			}))
			.sort((a, b) => (a.num ?? Infinity) - (b.num ?? Infinity));
	}

	/** Arrivals nobody has opened (tools/arrivals.py writes the file). No file means none. */
	arrivals(): Arrival[] {
		const out: Arrival[] = [];
		try {
			const data: unknown = JSON.parse(readFileSync(this.arrivalsPath(), "utf8"));
			if (!data || typeof data !== "object" || !("items" in data) || !Array.isArray(data.items)) return out;
			const items: unknown[] = data.items;
			for (const i of items) {
				if (!i || typeof i !== "object" || !("status" in i) || i.status !== "new" || !("id" in i)) continue;
				out.push({
					id: String(i.id),
					source: "source" in i && typeof i.source === "string" ? i.source : "",
					title: "title" in i && typeof i.title === "string" ? i.title : "",
					open: "open" in i && typeof i.open === "string" ? i.open : "",
				});
			}
		} catch { /* no queue file in this vault */ }
		return out;
	}

	/** Sources the last sync could not check (the tool records each under `sources`). */
	failedSources(): { name: string; error: string }[] {
		const out: { name: string; error: string }[] = [];
		try {
			const data: unknown = JSON.parse(readFileSync(this.arrivalsPath(), "utf8"));
			if (!data || typeof data !== "object" || !("sources" in data) || !data.sources || typeof data.sources !== "object") return out;
			for (const [name, state] of Object.entries(data.sources)) {
				if (!state || typeof state !== "object" || !("ok" in state) || state.ok !== false) continue;
				out.push({ name, error: "error" in state && typeof state.error === "string" ? state.error : "" });
			}
		} catch { /* no queue file in this vault */ }
		return out;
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
		} catch (e) {
			console.error("vault-dashboard seat watch:", e);
		}
		for (const fn of this.listeners) {
			try { fn(); } catch (e) { console.error("vault-dashboard seat watch listener:", e); }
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
	private seatStatus(): Map<string, SeatStatus> {
		const home = homedir().replace(/\\/g, "/");
		const best = new Map<string, { status: SeatStatus; mtime: number }>();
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
		const out = new Map<string, SeatStatus>();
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
		} catch { /* no registry in this vault: seats have no number */ }
		return this.nums.get(uuid) ?? null;
	}
}
