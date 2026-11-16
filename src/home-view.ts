import { ItemView, Notice, WorkspaceLeaf } from "obsidian";
import type DashboardPlugin from "./main";
import type { Arrival, DeskSeat } from "./seat-watch";
import { SessionInfo, arrivalLine, jumpTo, sessionInfo, settleArrival, typeToSeat } from "./desk";

/** Home base: the always-open panel in the main window's right sidebar. It shows what has
 *  arrived and every open seat, and it is where the operator acts on them: hand an arrival
 *  to a seat, close it, park it, go to a seat, or type a line to one.
 *
 *  It routes; it does not answer. A line sent to a seat is typed into that seat's input
 *  without Enter, so the operator reads it there and runs it. */

export const HOME_VIEW = "vault-home";
export const HOME_ICON = "inbox";

/** The dashboard's data file is large; its session lines change slowly. */
const INFO_REREAD_MS = 30000;

export class HomeView extends ItemView {
	private off: (() => void) | null = null;
	private bodyEl: HTMLElement | null = null;
	private seatPick: HTMLSelectElement | null = null;
	private painted = "";
	private info = new Map<number, SessionInfo>();
	private infoAt = 0;

	constructor(leaf: WorkspaceLeaf, private plugin: DashboardPlugin) {
		super(leaf);
	}

	getViewType(): string { return HOME_VIEW; }
	getDisplayText(): string { return "Home base"; }
	getIcon(): string { return HOME_ICON; }

	async onOpen(): Promise<void> {
		this.contentEl.empty();
		this.contentEl.addClass("vd-home");
		this.bodyEl = this.contentEl.createDiv({ cls: "vd-home-body" });

		// The line to a seat sits outside the repainted body, so a repaint never wipes typing.
		const send = this.contentEl.createDiv({ cls: "vd-home-send" });
		this.seatPick = send.createEl("select", { cls: "dropdown vd-home-pick", attr: { "aria-label": "Seat to send to" } });
		const line = send.createEl("input", { cls: "vd-home-line", attr: { type: "text", placeholder: "Type a line to a seat, then Enter", spellcheck: "false" } });
		line.addEventListener("keydown", ev => {
			if (ev.key !== "Enter" || ev.isComposing) return;
			const seat = this.pickedSeat();
			if (!seat) { new Notice("No seat to send to."); return; }
			const sent = typeToSeat(this.app, seat, line.value);
			if (!sent.ok) { new Notice(`Not sent: ${sent.why}`); return; }
			line.value = "";
		});

		this.painted = "";
		this.paint();
		this.off = this.plugin.watch?.onTick(() => this.paint()) ?? null;
	}

	async onClose(): Promise<void> {
		this.off?.();
		this.off = null;
	}

	private pickedSeat(): DeskSeat | null {
		const uuid = this.seatPick?.value;
		return this.plugin.watch?.seats().find(s => s.uuid === uuid) ?? null;
	}

	private sessionInfo(): Map<number, SessionInfo> {
		if (Date.now() - this.infoAt > INFO_REREAD_MS) {
			this.info = sessionInfo(this.plugin.remoteHost().claudeDir);
			this.infoAt = Date.now();
		}
		return this.info;
	}

	/** Repaint only when what is shown would change. */
	private paint(): void {
		const body = this.bodyEl, watch = this.plugin.watch;
		if (!body || !watch) return;
		const arrivals = watch.arrivals();
		const seats = watch.seats();
		const failed = watch.failedSources();
		const info = this.sessionInfo();
		const focusOf = (s: DeskSeat) => (s.num === null ? undefined : info.get(s.num))?.focus ?? "";
		const key = JSON.stringify([arrivals, failed, seats.map(s => [s.uuid, s.num, s.status, s.done, focusOf(s)])]);
		if (key === this.painted) return;
		this.painted = key;
		body.empty();

		this.heading(body, "Arrived", arrivals.length);
		if (arrivals.length === 0) body.createDiv({ cls: "vd-home-empty", text: "Nothing waiting." });
		for (const a of arrivals) this.arrivalRow(body, a, seats);
		for (const f of failed) body.createDiv({ cls: "vd-home-warn", text: `${f.name} could not be checked: ${f.error || "no reason given"}` });

		this.heading(body, "Seats", seats.length);
		if (seats.length === 0) body.createDiv({ cls: "vd-home-empty", text: "No seats open." });
		for (const seat of seats) {
			const row = body.createDiv({ cls: "vd-home-row vd-home-seat" });
			row.createSpan({ cls: `vd-sw-dot is-${seat.done ? "done" : seat.status ?? "idle"}` });
			row.createSpan({ cls: "vd-home-title", text: this.seatName(seat) });
			row.createSpan({ cls: "vd-home-sub vd-sw-private", text: focusOf(seat) });
			const state = seat.done ? "finished" : seat.status === "busy" ? "working" : "";
			if (state) row.createSpan({ cls: `vd-sw-aux is-${seat.done ? "done" : "busy"}`, text: state });
			row.addEventListener("click", () => jumpTo(this.app, seat.leaf));
		}
		this.fillSeatPick(seats);
	}

	private heading(parent: HTMLElement, text: string, count: number): void {
		const h = parent.createDiv({ cls: "vd-home-head" });
		h.createSpan({ text });
		if (count > 0) h.createSpan({ cls: "vd-home-count", text: String(count) });
	}

	private seatName(seat: DeskSeat): string {
		return seat.num === null ? "seat" : `s${seat.num}`;
	}

	private arrivalRow(parent: HTMLElement, a: Arrival, seats: DeskSeat[]): void {
		const row = parent.createDiv({ cls: "vd-home-row vd-home-arrival" });
		row.createDiv({ cls: "vd-home-title vd-sw-private", text: a.title || a.id });
		const foot = row.createDiv({ cls: "vd-home-foot" });
		foot.createSpan({ cls: "vd-home-sub", text: a.source });
		const hand = foot.createEl("select", { cls: "dropdown vd-home-hand", attr: { "aria-label": "Hand to a seat" } });
		hand.createEl("option", { text: "Hand to…", value: "" });
		for (const seat of seats) hand.createEl("option", { text: this.seatName(seat), value: seat.uuid });
		hand.addEventListener("change", () => {
			const seat = seats.find(s => s.uuid === hand.value);
			hand.value = "";
			if (!seat) return;
			const sent = typeToSeat(this.app, seat, arrivalLine(a));
			if (!sent.ok) new Notice(`Not handed over: ${sent.why}`);
		});
		const settle = (label: string, verb: "done" | "later") => {
			const b = foot.createEl("button", { cls: "vd-home-btn", text: label });
			b.addEventListener("click", () => settleArrival(this.plugin, a, verb, () => this.paint()));
		};
		settle("Done", "done");
		settle("Later", "later");
	}

	/** Keep the send box's seat list in step with the desk, and the operator's pick with it. */
	private fillSeatPick(seats: DeskSeat[]): void {
		const pick = this.seatPick;
		if (!pick) return;
		const had = pick.value;
		pick.empty();
		for (const seat of seats) pick.createEl("option", { text: this.seatName(seat), value: seat.uuid });
		if (seats.some(s => s.uuid === had)) pick.value = had;
	}
}
