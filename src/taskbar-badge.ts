import { readFileSync } from "fs";
import { DeskSeat, SeatWatch } from "./seat-watch";
import { ElectronWindow, electronWindowOf, remote } from "./electron-window";

/** Taskbar (Windows): one button per seat window, and an optional count on the home button.
 *
 *  A seat in its own pop-out window leaves the Obsidian taskbar group and gets its own button:
 *  Obsidian's icon with the last two digits of its session number on a dark plate ("31" for
 *  session 1131). The seat buttons sit side by side in seat order. When a seat finishes a turn
 *  and nobody has looked at it, a green dot with a black ring sits in front of its icon.
 *  Nothing flashes.
 *
 *  The main window keeps the Obsidian icon. It is the home button. With the count switched on
 *  its overlay counts finished, unseen seats plus arrivals nobody has opened. What counts as
 *  finished is SeatWatch's call. */

const HOME_COLOR = "#e8590c";
const DONE_COLOR = "#35d07f";
const INK = "#0b0b0b";
/** Obsidian's taskbar identity on Windows (its installer's app id). A window given any other
 *  id leaves the Obsidian group; giving this one back returns it. */
const OBSIDIAN_APP_ID = "md.obsidian";
/** How long seat windows keep a holding id before their real ids are issued. The taskbar moved
 *  buttons with 100 ms in a test and ignored a change with no pause at all. */
const REGROUP_PAUSE_MS = 400;
/** The label plate on a seat icon, in the icon's 256-pixel space. */
const PLATE = { x: 16, y: 128, w: 224, h: 128, padX: 16, padY: 12 };

/** A seat window's own taskbar identity. */
function seatAppId(num: number): string {
	return `${OBSIDIAN_APP_ID}.seat.${num}`;
}

export class TaskbarBadge {
	private off: (() => void) | null = null;
	private homeShown = "";
	private styled = new Map<ElectronWindow, { num: number; done: boolean }>();   // seat windows with their own button -> what it shows
	private regrouping: number | null = null;         // timer between the holding ids and the real ones
	private appIcon: unknown = null;                  // Obsidian's own icon, to give a window back
	private gem: ImageBitmap | null = null;           // the same icon, to draw seat buttons on
	private digitPx = 0;                              // seat label font size, measured on first use

	/** `homeCount` says whether the main button shows a count; read on every tick. */
	constructor(private watch: SeatWatch, private homeCount: () => boolean) {}

	start(): void {
		if (this.off !== null || process.platform !== "win32") return;
		// Obsidian's own icon ships inside its app archive; seat buttons are drawn on top of it.
		if (this.appIcon === null && "resourcesPath" in process && typeof process.resourcesPath === "string") {
			try {
				const png = readFileSync(`${process.resourcesPath}/obsidian.asar/icon.png`);
				this.appIcon = remote.nativeImage.createFromBuffer(png);
				void createImageBitmap(new Blob([png], { type: "image/png" })).then(bmp => { this.gem = bmp; });
			} catch { /* no icon to draw on: seats stay under the Obsidian button */ }
		}
		this.paintHome(null, "");                       // drop any overlay a previous load left behind
		this.off = this.watch.onTick(() => this.render());
		this.render();
	}

	stop(): void {
		if (this.off === null) return;
		this.off();
		this.off = null;
		this.homeShown = "";
		this.paintHome(null, "");
		if (this.regrouping !== null) window.clearTimeout(this.regrouping);
		this.regrouping = null;
		for (const ew of [...this.styled.keys()]) this.giveBack(ew);
	}

	/** Repaint now, after a setting changed. Does nothing while stopped. */
	refresh(): void {
		if (this.off !== null) this.render();
	}

	private render(): void {
		try {
			const seats = this.watch.seats();
			this.renderHome(seats);
			this.renderSeatButtons(seats);
		} catch (e) {
			console.error("vault-dashboard taskbar:", e);
		}
	}

	/** The home button: finished, unseen seats plus arrivals nobody has opened. With the count
	 *  switched off nothing is painted, and an overlay already there is cleared. */
	private renderHome(seats: DeskSeat[]): void {
		const done = seats.filter(s => s.done);
		const arrivals = this.watch.arrivals().length;
		const total = this.homeCount() ? done.length + arrivals : 0;
		if (total === 0) {
			if (this.homeShown !== "") this.paintHome(null, "");
			this.homeShown = "";
			return;
		}
		const parts: string[] = [];
		if (done.length > 0) parts.push(`done: ${done.map(s => s.num ?? "a seat").join(", ")}`);
		if (arrivals > 0) parts.push(`${arrivals} arrived`);
		const desc = parts.join("; ");
		if (desc === this.homeShown) return;
		this.homeShown = desc;
		this.paintHome(this.homeIcon(total > 9 ? "9+" : String(total)), desc);
	}

	/** The overlay goes on the main window only: pop-outs without a seat share its button. */
	private paintHome(image: unknown, desc: string): void {
		electronWindowOf(window)?.setOverlayIcon(image, desc);
	}

	/** Every pop-out window that holds a seat gets its own taskbar button. Seats that sit as
	 *  tabs in the main window stay under the home button. */
	private renderSeatButtons(seats: DeskSeat[]): void {
		const gem = this.gem;
		if (this.appIcon === null || gem === null) return;   // nothing to draw on or give a window back with
		const want = new Map<ElectronWindow, { num: number; visible: boolean; done: boolean }>();
		for (const seat of seats) {
			const el = seat.leaf.view.containerEl;
			const win = el.ownerDocument.defaultView;
			if (!win || win === window) continue;
			const ew = electronWindowOf(win);
			if (!ew || seat.num === null) continue;
			const visible = el.offsetParent !== null;
			const had = want.get(ew);
			const done = seat.done || (had?.done ?? false);
			// A window with several seats is named for the one showing; the dot covers all of them.
			if (!had || (visible && !had.visible)) want.set(ew, { num: seat.num, visible, done });
			else had.done = done;
		}
		let gained = false;
		for (const [ew, seat] of want) {
			const had = this.styled.get(ew);
			if (had && had.num === seat.num && had.done === seat.done) continue;
			// A new button, or the window now shows another seat. A done change is the icon only.
			if (!had || had.num !== seat.num) gained = true;
			ew.setIcon(this.seatIcon(gem, String(seat.num % 100).padStart(2, "0"), seat.done));
			this.styled.set(ew, { num: seat.num, done: seat.done });
		}
		for (const ew of [...this.styled.keys()]) {
			if (!want.has(ew)) this.giveBack(ew);
		}
		// Losing a button leaves the rest together and in order; only a new one breaks the block.
		if (gained) this.regroup();
	}

	/** Put the seat buttons side by side in seat order.
	 *
	 *  Windows adds a button at the end of the taskbar when a window's app id changes, and
	 *  leaves it alone when the id is set to what it already is. So every seat window gets a
	 *  holding id, the taskbar gets time to see it, and then the real ids go out in ascending
	 *  seat order: the buttons line up at the end in that order. The pause is needed. Without
	 *  it the taskbar only ever sees the final id and moves nothing. The icon stays on the
	 *  window through both changes. */
	private regroup(): void {
		if (this.regrouping !== null) window.clearTimeout(this.regrouping);
		for (const [ew, seat] of this.styled) {
			if (!ew.isDestroyed()) ew.setAppDetails({ appId: `${seatAppId(seat.num)}.moving` });
		}
		this.regrouping = window.setTimeout(() => {
			this.regrouping = null;
			const inOrder = [...this.styled].sort((a, b) => a[1].num - b[1].num);
			for (const [ew, seat] of inOrder) {
				if (!ew.isDestroyed()) ew.setAppDetails({ appId: seatAppId(seat.num) });
			}
		}, REGROUP_PAUSE_MS);
	}

	/** Return a window to the Obsidian group with Obsidian's icon. */
	private giveBack(ew: ElectronWindow): void {
		this.styled.delete(ew);
		if (ew.isDestroyed()) return;
		if (this.appIcon !== null) ew.setIcon(this.appIcon);
		ew.setAppDetails({ appId: OBSIDIAN_APP_ID });
	}

	/** The count on the home button. Windows draws a taskbar overlay at 16 logical pixels, so it
	 *  is drawn at exactly that many device pixels; any other size is resampled and blurs. */
	private homeIcon(label: string): unknown {
		const size = Math.round(16 * remote.screen.getPrimaryDisplay().scaleFactor);
		const c = document.createElement("canvas");
		c.width = size; c.height = size;
		const g = c.getContext("2d");
		if (!g) return null;
		const r = size / 2;
		g.fillStyle = INK;
		g.beginPath(); g.arc(r, r, r, 0, Math.PI * 2); g.fill();
		g.fillStyle = HOME_COLOR;
		g.beginPath(); g.arc(r, r, r - Math.max(1, size / 12), 0, Math.PI * 2); g.fill();
		g.fillStyle = "#fff";
		g.font = `bold ${Math.round(size * (label.length > 1 ? 0.5 : 0.68))}px "Segoe UI", sans-serif`;
		g.textAlign = "center"; g.textBaseline = "middle";
		g.fillText(label, r, r + size * 0.04);
		return remote.nativeImage.createFromDataURL(c.toDataURL("image/png"));
	}

	/** A seat's button: Obsidian's icon, the session label on a solid dark plate over the bottom
	 *  half, and, when the seat is finished and unseen, a green dot with a black ring in front.
	 *
	 *  Drawn at 256 and shown by Windows at 24 logical pixels (30 at 125%), so every edge is a
	 *  whole pixel here and the plate's top edge is at half height, a whole pixel at any size. */
	private seatIcon(gem: ImageBitmap, label: string, done: boolean): unknown {
		const c = document.createElement("canvas");
		c.width = 256; c.height = 256;
		const g = c.getContext("2d");
		if (!g) return null;
		g.drawImage(gem, 0, 0, 256, 256);
		g.fillStyle = INK;
		g.beginPath(); g.roundRect(PLATE.x, PLATE.y, PLATE.w, PLATE.h, 32); g.fill();
		g.fillStyle = "#fff";
		g.font = `bold ${this.digitSize(g)}px "Segoe UI", sans-serif`;
		g.textAlign = "left"; g.textBaseline = "alphabetic";
		// Centered on the ink of these digits, not on the font's line box.
		const m = g.measureText(label);
		g.fillText(label,
			Math.round(PLATE.x + PLATE.w / 2 - (m.actualBoundingBoxRight - m.actualBoundingBoxLeft) / 2),
			Math.round(PLATE.y + PLATE.h / 2 + (m.actualBoundingBoxAscent - m.actualBoundingBoxDescent) / 2));
		if (done) {
			// An 18-pixel ring is two device pixels on the taskbar; a thinner one disappears.
			g.fillStyle = INK;
			g.beginPath(); g.arc(204, 52, 52, 0, Math.PI * 2); g.fill();
			g.fillStyle = DONE_COLOR;
			g.beginPath(); g.arc(204, 52, 34, 0, Math.PI * 2); g.fill();
		}
		return remote.nativeImage.createFromDataURL(c.toDataURL("image/png"));
	}

	/** The largest bold digits whose ink stays inside the plate's padding. Measured once on
	 *  "88", the widest pair, so every seat's label is the same size. */
	private digitSize(g: CanvasRenderingContext2D): number {
		if (this.digitPx !== 0) return this.digitPx;
		const maxW = PLATE.w - 2 * PLATE.padX, maxH = PLATE.h - 2 * PLATE.padY;
		let px = 200;
		for (; px > 40; px -= 2) {
			g.font = `bold ${px}px "Segoe UI", sans-serif`;
			const m = g.measureText("88");
			if (m.actualBoundingBoxLeft + m.actualBoundingBoxRight <= maxW
				&& m.actualBoundingBoxAscent + m.actualBoundingBoxDescent <= maxH) break;
		}
		this.digitPx = px;
		return px;
	}
}
