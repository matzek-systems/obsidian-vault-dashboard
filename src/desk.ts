import { App, Notice, WorkspaceLeaf } from "obsidian";
import { execFile } from "child_process";
import { readFileSync } from "fs";
import type DashboardPlugin from "./main";
import type { Arrival, DeskSeat } from "./seat-watch";
import { electronWindowOf } from "./electron-window";
import { listSeats, typeInto } from "./seat-send";

/** Desk actions the switcher and the home base share: go to a leaf, hand something to a
 *  seat, settle an arrival. */

export interface SessionInfo { lane: string; focus: string }

/** Lane and focus per open session, from the dashboard's data file. No file: empty. */
export function sessionInfo(claudeDir: string): Map<number, SessionInfo> {
	const out = new Map<number, SessionInfo>();
	try {
		const data: unknown = JSON.parse(readFileSync(`${claudeDir}/System Operations/state/dashboard-data.json`, "utf8"));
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

/** Bring a leaf's window forward and put the keyboard in it. */
export function jumpTo(app: App, leaf: WorkspaceLeaf): void {
	void app.workspace.revealLeaf(leaf);
	const ew = electronWindowOf(leaf.view.containerEl.ownerDocument.defaultView);
	if (ew) {
		if (ew.isMinimized()) ew.restore();
		ew.focus();
	}
	app.workspace.setActiveLeaf(leaf, { focus: true });
	// A seat's terminal takes the keyboard only when its PaneController is told to.
	const view = leaf.view;
	if (!("pane" in view)) return;
	const pane = view.pane;
	if (!pane || typeof pane !== "object" || !("focus" in pane) || typeof pane.focus !== "function") return;
	try { pane.focus(); } catch { /* no terminal in the seat yet */ }
}

/** Type `text` into a seat's input, without Enter, and go there. Refused when the seat's
 *  input already holds text. */
export function typeToSeat(app: App, seat: DeskSeat, text: string): { ok: boolean; why: string } {
	const target = listSeats(app).find(t => t.leaf === seat.leaf);
	return target ? typeInto(app, target, text) : { ok: false, why: "the seat closed" };
}

/** The one line a seat is given for an arrival: what it is, how to read it, how to close it. */
export function arrivalLine(a: Arrival): string {
	return `Arrival ${a.id} from ${a.source}: ${a.title}.${a.open ? ` Read it with: ${a.open}` : ""} When it is handled, run: python tools/arrivals.py done --id ${a.id}`;
}

/** Mark an arrival done or parked through tools/arrivals.py, then run `after`. */
export function settleArrival(plugin: DashboardPlugin, a: Arrival, verb: "done" | "later", after: () => void): void {
	const host = plugin.remoteHost();
	execFile(host.pythonCmd, [`${host.claudeDir}/tools/arrivals.py`, verb, "--id", a.id], { cwd: host.claudeDir, windowsHide: true, timeout: 30_000 }, err => {
		if (err) new Notice(`Arrival not marked ${verb}: ${err.message.slice(0, 120)}`);
		after();
	});
}
