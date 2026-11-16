import { App } from "obsidian";
import type { Rect } from "./switcher-layout";

/** The slice of Electron's BrowserWindow this plugin uses. */
export interface ElectronWindow {
	setOverlayIcon(image: unknown, description: string): void;
	setIcon(image: unknown): void;
	setAppDetails(details: { appId: string }): void;
	isDestroyed(): boolean;
	isMinimized(): boolean;
	isMaximized(): boolean;
	restore(): void;
	unmaximize(): void;
	focus(): void;
	getBounds(): Rect;
	setBounds(bounds: Rect): void;
}

interface ElectronRemote {
	nativeImage: { createFromDataURL(url: string): unknown; createFromBuffer(png: Buffer): unknown };
	screen: {
		getPrimaryDisplay(): { scaleFactor: number };
		getDisplayMatching(bounds: Rect): { workArea: Rect };
	};
}

// Electron is not in this project's typings; these members are all the plugin uses.
const electron = require("electron") as { remote: ElectronRemote };
export const remote = electron.remote;

/** Obsidian attaches each window's BrowserWindow as `electronWindow`; its typings do not declare it. */
export function electronWindowOf(win: unknown): ElectronWindow | null {
	if (!win || typeof win !== "object" || !("electronWindow" in win)) return null;
	const ew = win.electronWindow;
	if (!ew || typeof ew !== "object" || !("setOverlayIcon" in ew) || !("setBounds" in ew)) return null;
	// The methods are present; Electron's own types are not in this project.
	const typed = ew as ElectronWindow;
	return typed;
}

/** The main window, then every pop-out. `workspace.floatingSplit.children[].win` holds the
 *  pop-outs; Obsidian's typings do not declare it. */
export function appWindows(app: App): Window[] {
	const out: Window[] = [window];
	const workspace = app.workspace;
	if (!("floatingSplit" in workspace)) return out;
	const split = workspace.floatingSplit;
	if (!split || typeof split !== "object" || !("children" in split) || !Array.isArray(split.children)) return out;
	const children: unknown[] = split.children;
	for (const child of children) {
		if (!child || typeof child !== "object" || !("win" in child)) continue;
		const win = child.win;
		if (win && typeof win === "object" && "document" in win && "closed" in win && win.closed === false) {
			// A pop-out's own Window object; the checks above are all a plain object can prove.
			const popout = win as Window;
			out.push(popout);
		}
	}
	return out;
}
