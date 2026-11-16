import { readFileSync } from "fs";
import { DeskSeat, SeatWatch } from "./seat-watch";
import { ElectronWindow, electronWindowOf, remote } from "./electron-window";

/** Taskbar (Windows): one button per seat window, and a count on the home button.
 *
 *  A seat in its own pop-out window leaves the Obsidian taskbar group and gets its own button:
 *  Obsidian's icon with the last two digits of its session number on a dark plate ("31" for
 *  session 1131). When that seat finishes a turn and nobody has looked at it, a green dot with
 *  a black ring sits in front of the icon. Nothing flashes.
 *
 *  The main window keeps the Obsidian icon. It is the home button: its overlay counts finished,
 *  unseen seats plus arrivals nobody has opened. What counts as finished is SeatWatch's call. */

const HOME_COLOR = "#e8590c";
const DONE_COLOR = "#35d07f";
const INK = "#0b0b0b";
/** Obsidian's taskbar identity on Windows (its installer's app id). A window given any other
 *  id leaves the Obsidian group; giving this one back returns it. */
const OBSIDIAN_APP_ID = "md.obsidian";

export class TaskbarBadge {
	private off: (() => void) | null = null;
	private homeShown = "";
	private styled = new Map<ElectronWindow, string>();   // seat windows with their own button -> what it shows
	private appIcon: unknown = null;                  // Obsidian's own icon, to give a window back
	private gem: ImageBitmap | null = null;           // the same icon, to draw seat buttons on

	constructor(private watch: SeatWatch) {}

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
		for (const ew of [...this.styled.keys()]) this.giveBack(ew);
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

	/** The home button: finished, unseen seats plus arrivals nobody has opened. */
	private renderHome(seats: DeskSeat[]): void {
		const done = seats.filter(s => s.done);
		const arrivals = this.watch.arrivals().length;
		const total = done.length + arrivals;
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
		for (const [ew, seat] of want) {
			const key = `${seat.num}|${seat.done}`;
			if (this.styled.get(ew) === key) continue;
			ew.setAppDetails({ appId: `${OBSIDIAN_APP_ID}.seat.${seat.num}` });
			ew.setIcon(this.seatIcon(gem, String(seat.num % 100).padStart(2, "0"), seat.done));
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

	/** A seat's button: Obsidian's icon, the session label on a dark plate across the bottom,
	 *  and, when the seat is finished and unseen, a green dot with a black ring in front. */
	private seatIcon(gem: ImageBitmap, label: string, done: boolean): unknown {
		const c = document.createElement("canvas");
		c.width = 256; c.height = 256;
		const g = c.getContext("2d");
		if (!g) return null;
		g.drawImage(gem, 0, 0, 256, 256);
		g.fillStyle = "rgba(11, 11, 11, 0.86)";
		g.beginPath(); g.roundRect(28, 138, 200, 110, 34); g.fill();
		g.fillStyle = "#fff";
		g.font = `bold 104px "Segoe UI", sans-serif`;
		g.textAlign = "center"; g.textBaseline = "middle";
		g.fillText(label, 128, 198);
		if (done) {
			g.fillStyle = INK;
			g.beginPath(); g.arc(208, 48, 44, 0, Math.PI * 2); g.fill();
			g.fillStyle = DONE_COLOR;
			g.beginPath(); g.arc(208, 48, 34, 0, Math.PI * 2); g.fill();
		}
		return remote.nativeImage.createFromDataURL(c.toDataURL("image/png"));
	}
}
