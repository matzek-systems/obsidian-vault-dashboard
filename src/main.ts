import { Plugin, ItemView, WorkspaceLeaf, TFile, setIcon, Notice, PluginSettingTab, Setting, App, FileSystemAdapter } from "obsidian";
import { execFile, spawn } from "child_process";
import { existsSync } from "fs";
import { DashboardView } from "./operator-panel";
import { ControlSocket, runLauncher, RemoteHost } from "./remote-control";
import { resolveWorkDir, workRel } from "./workdir";
import { TaskbarBadge } from "./taskbar-badge";
import { SeatWatch } from "./seat-watch";
import { Switcher } from "./switcher";
import type { GroupMode } from "./switcher-model";
import { HomeView, HOME_VIEW, HOME_ICON } from "./home-view";

const VIEW_TYPE = "vault-dashboard";
const ICON = "layout-dashboard";

const PROCESS_VIEW_TYPE = "vault-process-status";
const PROCESS_ICON = "activity";

const roadmapsFolder = () => `${workRel()}/Roadmaps`;
const processStatusFile = () => `${workRel()}/System Operations/state/process-status.json`;
const PROCESS_STATUS_REFRESH_MS = 5000;
const sessionRegistryFile = () => `${workRel()}/System Operations/session-registry.json`;

interface ProcessEntry {
	label: string;
	pid: number | null;
	ram_mb: number | null;
	uptime_seconds: number | null;
	port: number | null;
	port_listening: boolean | null;
	cmd_short: string | null;
	status: "running" | "stopped";
	instance_count?: number;
	/** argv relative to the Claude dir, set by the collector on stopped rows that
	 *  have a launcher (tools/process-status-collector.py LAUNCH_COMMANDS). */
	launch?: string[] | null;
	/** argv for a running row's restart (collector RESTART_COMMANDS); the phone server today. */
	restart?: string[] | null;
	/** Group rows only (SYS-544): the untracked python processes behind the row, largest first. */
	children?: ProcessChild[] | null;
}

interface ProcessChild {
	script: string;
	pid: number;
	ram_mb: number | null;
	uptime_seconds: number | null;
	/** "s1001" when the parent chain reaches a running Claude Code seat, else null. */
	session: string | null;
}

interface ProcessStatusPayload {
	collected_at: number;
	collector_pid?: number;
	total_ram_mb?: number;
	error?: string;
	processes: ProcessEntry[];
}

interface SessionEntry {
	uuid: string;
	jsonl?: string;
	date?: string;
	focus?: string;
	write_zone?: string;
	status?: string;
}

interface SessionRegistry {
	next_session?: number;
	last_close?: string;
	sessions: Record<string, SessionEntry>;
}

/** workspace-shell's own view type. Used to tell a session open in a seat in this
 *  Obsidian ("attached") from one that is merely live in another terminal. */
const WS_SHELL_VIEW_TYPE = "workspace-shell";

type SessionState = "attached" | "live" | "detached";

interface SessionRow {
	num: string;
	uuid: string;
	state: SessionState;
	focus: string;
	zone: string;
	date: string;
	/** Milliseconds since the transcript was last written; null when there is no transcript. */
	idleMs: number | null;
	resumable: boolean;
	leaf?: WorkspaceLeaf;
}

interface DashboardSettings {
	// Pinned roadmap basenames in display order. Empty = auto mode (all active
	// roadmaps, busiest first). Migrates cleanly from the old ["","",""] tuple
	// (the empties are filtered out → []).
	tabs: string[];
	openOnStartup: boolean;
	pythonCmd: string;
	// v5 lane view (SYS-485, schema 4): per-lane collapsed/open state for the
	// WAITING / backlog / INBOX / decisions "+N" <details> sections, keyed
	// "<lane>::<sectionKey>" -> open(true)/closed(false, or absent). Written
	// directly via this.plugin.saveData() from operator-panel.ts's toggle
	// listeners (NOT via saveSettings(), which re-renders every open dashboard
	// leaf -- a repaint on every collapse/expand click would be janky and can
	// fight the very <details> being toggled).
	collapsed: Record<string, boolean>;
	// Remote (DL-689, session 942): the plugin runs the phone server (tools/remote) with
	// Obsidian - restart on load, stop on unload - and opens the loopback control socket
	// the server uses to reach workspace-shell panes.
	remoteServer: boolean;
	controlPort: number;
	// Taskbar (Windows): each seat window gets its own taskbar button with a done dot.
	// `homeCount` adds a count of finished seats on the main window's button.
	taskbarBadge: boolean;
	homeCount: boolean;
	// Switcher: a button in every window's title bar opens one list of all open seats, notes
	// and arrivals. `switcherGroup` is how that list is grouped; the list itself changes it.
	switcher: boolean;
	switcherGroup: GroupMode;
	// Home base: the panel in the main window's right sidebar with arrivals and seats.
	homeBase: boolean;
}

const DEFAULT_SETTINGS: DashboardSettings = {
	tabs: [],
	openOnStartup: false,
	pythonCmd: "python",
	collapsed: {},
	remoteServer: true,
	controlPort: 8379,
	homeBase: true,
	taskbarBadge: true,
	homeCount: false,
	switcher: true,
	switcherGroup: "project",
};

interface WI {
	id: string;
	status: string;
	summary: string;
	depends?: string;
	stale?: boolean;
}

interface ProjectData {
	file: TFile;
	label: string;
	content: string;
	status: string;
	wis: WI[];
	whereImAt: string;
	liveSession: string | null;
	recentlyDone: { id: string; summary: string; date: string }[];
}

export default class DashboardPlugin extends Plugin {
	settings: DashboardSettings = DEFAULT_SETTINGS;
	control: ControlSocket | null = null;
	badge: TaskbarBadge | null = null;
	watch: SeatWatch | null = null;
	switcher: Switcher | null = null;

	remoteHost(): RemoteHost {
		const base = ((this.app.vault.adapter as any).basePath as string).replace(/\\/g, "/");
		const cfg = (this.app.vault.configDir as string) || ".obsidian";
		return { app: this.app, pythonCmd: this.settings.pythonCmd || "python", vaultPath: base,
			claudeDir: `${base}/${workRel()}`, pluginDir: `${base}/${cfg}/plugins/${this.manifest.id}` };
	}

	async onload() {
		const adapter = this.app.vault.adapter;
		if (adapter instanceof FileSystemAdapter) resolveWorkDir(adapter.getBasePath());
		await this.loadSettings();
		this.registerView(VIEW_TYPE, (leaf: WorkspaceLeaf) => new DashboardView(leaf, this));
		this.addRibbonIcon(ICON, "Open Dashboard", () => this.activateDashboard());
		this.addCommand({ id: "open-dashboard", name: "Open Dashboard", callback: () => this.activateDashboard() });

		this.registerView(PROCESS_VIEW_TYPE, (leaf: WorkspaceLeaf) => new ProcessStatusView(leaf, this));
		this.addRibbonIcon(PROCESS_ICON, "Open processes", () => this.activateProcessStatus());
		this.addCommand({ id: "open-process-status", name: "Open processes", callback: () => this.activateProcessStatus() });

		this.addSettingTab(new DashboardSettingTab(this.app, this));

		if (this.settings.openOnStartup) {
			this.app.workspace.onLayoutReady(() => this.activateDashboard());
		}

		// Remote (DL-689): control socket first (the server's first request may come at once),
		// then the server itself. --restart, not --ensure: a plugin load must run the code on
		// disk, and a stale server from a crashed Obsidian must not survive a fresh start.
		this.control = new ControlSocket(() => this.remoteHost(), this.settings.controlPort);
		this.control.start();
		// 1.5 s late: on a plugin bounce, onunload's --stop is still terminating the old server;
		// let it finish (and drop its pid file) before the new one starts.
		if (this.settings.remoteServer) setTimeout(() => runLauncher(this.remoteHost(), "--restart"), 1500);

		const watch = this.watch = new SeatWatch(this.app,
			() => `${this.remoteHost().claudeDir}/System Operations/session-registry.json`,
			() => `${this.remoteHost().claudeDir}/System Operations/state/arrivals.json`);
		this.badge = new TaskbarBadge(watch, () => this.settings.homeCount);
		this.switcher = new Switcher(this, watch);
		this.addCommand({
			id: "open-switcher", name: "Switch seat, note or window",
			hotkeys: [{ modifiers: ["Alt"], key: "`" }],
			callback: () => this.switcher?.toggle(),
		});
		this.registerView(HOME_VIEW, (leaf: WorkspaceLeaf) => new HomeView(leaf, this));
		this.addRibbonIcon(HOME_ICON, "Open home base", () => void this.showHome(true));
		this.addCommand({ id: "open-home-base", name: "Open home base", callback: () => void this.showHome(true) });
		this.app.workspace.onLayoutReady(() => {
			this.watch?.start();
			if (this.settings.taskbarBadge) this.badge?.start();
			if (this.settings.switcher) this.switcher?.start();
			if (this.settings.homeBase) void this.showHome(false);
		});

		// Arrivals queue: ask its sources (an outside agent's output) every five minutes. The
		// tool records a failed source in the queue file itself; a vault without it is skipped.
		const syncArrivals = () => {
			const host = this.remoteHost();
			const script = `${host.claudeDir}/tools/arrivals.py`;
			if (!existsSync(script)) return;
			execFile(host.pythonCmd, [script, "sync"], { cwd: host.claudeDir, windowsHide: true, timeout: 120_000 }, () => {});
		};
		this.app.workspace.onLayoutReady(syncArrivals);
		this.registerInterval(window.setInterval(syncArrivals, 5 * 60_000));
	}

	onunload() {
		this.control?.stop();
		this.control = null;
		if (this.settings.remoteServer) runLauncher(this.remoteHost(), "--stop");
		this.switcher?.stop();
		this.switcher = null;
		this.badge?.stop();
		this.badge = null;
		this.watch?.stop();
		this.watch = null;
	}

	async activateDashboard() {
		const { workspace } = this.app;
		const existing = workspace.getLeavesOfType(VIEW_TYPE);
		if (existing.length > 0) { workspace.revealLeaf(existing[0]); return; }
		const leaf = workspace.getLeaf("tab");
		await leaf.setViewState({ type: VIEW_TYPE, active: true });
	}

	async activateProcessStatus() {
		const { workspace } = this.app;
		const existing = workspace.getLeavesOfType(PROCESS_VIEW_TYPE);
		if (existing.length > 0) { workspace.revealLeaf(existing[0]); return; }
		const leaf = workspace.getLeaf("tab");
		await leaf.setViewState({ type: PROCESS_VIEW_TYPE, active: true });
	}

	/** Put the home base in the right sidebar. The first time, the sidebar opens at a third
	 *  of the window; after that Obsidian remembers where the operator left it, and only
	 *  `reveal` (the command, the ribbon icon) brings it forward. */
	async showHome(reveal: boolean): Promise<void> {
		const { workspace } = this.app;
		const existing = workspace.getLeavesOfType(HOME_VIEW);
		if (existing.length > 0) {
			if (reveal) await workspace.revealLeaf(existing[0]);
			return;
		}
		// Not `active`: opening the panel must not take the keyboard from a seat or a note.
		await workspace.ensureSideLeaf(HOME_VIEW, "right", { active: false, reveal: true });
		// Obsidian's typings do not declare the sidebar's setSize.
		const side = workspace.rightSplit;
		if ("setSize" in side && typeof side.setSize === "function") side.setSize(Math.round(window.innerWidth / 3));
		workspace.requestSaveLayout();
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
	}

	async saveSettings() {
		await this.saveData(this.settings);
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
			(leaf.view as DashboardView).render();
		}
	}

	discoverRoadmaps(): TFile[] {
		// Match Mesenchyme: only files whose name contains "roadmap" — excludes
		// _Proposals.md and other non-roadmap planning files in the folder.
		return this.app.vault.getFiles().filter(f =>
			f.path.startsWith(roadmapsFolder() + "/") && f.extension === "md"
			&& /roadmap/i.test(f.name)
		);
	}
}

// ── Settings Tab ────────────────────────────────────────

class DashboardSettingTab extends PluginSettingTab {
	plugin: DashboardPlugin;

	constructor(app: App, plugin: DashboardPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		containerEl.createEl("h2", { text: "Dashboard Tabs" });
		containerEl.createEl("p", {
			text: "Choose which roadmaps appear as tabs and reorder them. Leave the list empty to auto-show every active roadmap, busiest first (by active-WI count).",
			cls: "setting-item-description",
		});

		const labelOf = (b: string) => b.replace(" Roadmap", "").replace(/^_/, "");
		const selected = this.plugin.settings.tabs.filter(t => t !== "");

		const persist = async () => {
			this.plugin.settings.tabs = selected;
			await this.plugin.saveSettings();
			this.display();
		};

		if (selected.length === 0) {
			containerEl.createEl("p", {
				text: "Auto mode: all active roadmaps, busiest first.",
				cls: "setting-item-description",
			});
		}

		// Pinned roadmaps, in order, each with move-up / move-down / remove.
		selected.forEach((basename, i) => {
			const row = new Setting(containerEl).setName(labelOf(basename));
			row.addExtraButton(b => b
				.setIcon("chevron-up").setTooltip("Move up").setDisabled(i === 0)
				.onClick(() => { [selected[i - 1], selected[i]] = [selected[i], selected[i - 1]]; persist(); }));
			row.addExtraButton(b => b
				.setIcon("chevron-down").setTooltip("Move down").setDisabled(i === selected.length - 1)
				.onClick(() => { [selected[i + 1], selected[i]] = [selected[i], selected[i + 1]]; persist(); }));
			row.addExtraButton(b => b
				.setIcon("x").setTooltip("Remove").onClick(() => { selected.splice(i, 1); persist(); }));
		});

		// Add a roadmap that isn't pinned yet.
		const remaining = this.plugin.discoverRoadmaps()
			.map(r => r.basename)
			.filter(b => !selected.includes(b));
		if (remaining.length > 0) {
			new Setting(containerEl)
				.setName("Add roadmap tab")
				.addDropdown(drop => {
					drop.addOption("", "(choose…)");
					for (const b of remaining) drop.addOption(b, labelOf(b));
					drop.setValue("");
					drop.onChange(v => { if (v) { selected.push(v); persist(); } });
				});
		}

		new Setting(containerEl)
			.setName("Open dashboard on startup")
			.setDesc("Open the dashboard tab when Obsidian launches (instead of or alongside the home note).")
			.addToggle(t => {
				t.setValue(this.plugin.settings.openOnStartup);
				t.onChange(async v => {
					this.plugin.settings.openOnStartup = v;
					await this.plugin.saveSettings();
				});
			});

		containerEl.createEl("h2", { text: "Remote (phone app)" });
		containerEl.createEl("p", {
			text: "The phone server (tools/remote) runs with Obsidian: restarted when this plugin loads, stopped when it unloads. Toggle the plugin to reboot it; the Processes view has a Restart too.",
			cls: "setting-item-description",
		});
		new Setting(containerEl)
			.setName("Run the phone server with Obsidian")
			.setDesc("Off = the server is left alone (launch it by hand or from the Processes view).")
			.addToggle(t => {
				t.setValue(this.plugin.settings.remoteServer);
				t.onChange(async v => {
					this.plugin.settings.remoteServer = v;
					await this.plugin.saveSettings();
					if (v) runLauncher(this.plugin.remoteHost(), "--ensure");
				});
			});
		new Setting(containerEl)
			.setName("Control port")
			.setDesc("Loopback port the server uses to reach seats through this plugin (default 8379). Takes effect on the next plugin load.")
			.addText(t => {
				t.setPlaceholder("8379");
				t.setValue(String(this.plugin.settings.controlPort));
				t.onChange(async v => {
					const n = parseInt(v.trim(), 10);
					if (n > 1024 && n < 65536) { this.plugin.settings.controlPort = n; await this.plugin.saveSettings(); }
				});
			});

		containerEl.createEl("h2", { text: "Taskbar" });
		containerEl.createEl("p", {
			text: "Windows only. A seat in its own window gets its own taskbar button, labelled with the last two digits of its session number. The seat buttons sit together, in number order. A green dot on one means the seat finished a turn and you have not looked at it. Looking at a seat clears it.",
			cls: "setting-item-description",
		});
		new Setting(containerEl)
			.setName("Seat buttons on the taskbar")
			.addToggle(t => {
				t.setValue(this.plugin.settings.taskbarBadge);
				t.onChange(async v => {
					this.plugin.settings.taskbarBadge = v;
					await this.plugin.saveSettings();
					if (v) this.plugin.badge?.start(); else this.plugin.badge?.stop();
				});
			});
		new Setting(containerEl)
			.setName("Count on the Obsidian button")
			.setDesc("The main Obsidian button shows how many seats finished and how many arrivals are unopened. Needs the seat buttons on.")
			.addToggle(t => {
				t.setValue(this.plugin.settings.homeCount);
				t.onChange(async v => {
					this.plugin.settings.homeCount = v;
					await this.plugin.saveSettings();
					this.plugin.badge?.refresh();
				});
			});

		containerEl.createEl("h2", { text: "Switcher" });
		containerEl.createEl("p", {
			text: "One list of every open seat, note and arrival across all windows. A button beside minimize in each window opens it, and so does the \"Switch seat, note or window\" command (Alt+` unless you change it under Hotkeys). Grouping is changed in the list itself.",
			cls: "setting-item-description",
		});
		new Setting(containerEl)
			.setName("Switcher button in every window's title bar")
			.addToggle(t => {
				t.setValue(this.plugin.settings.switcher);
				t.onChange(async v => {
					this.plugin.settings.switcher = v;
					await this.plugin.saveSettings();
					if (v) this.plugin.switcher?.start(); else this.plugin.switcher?.stop();
				});
			});

		containerEl.createEl("h2", { text: "Home base" });
		containerEl.createEl("p", {
			text: "A panel in the right sidebar of the main window: what has arrived, every open seat, and a line to type to a seat. \"Open home base\" brings it forward.",
			cls: "setting-item-description",
		});
		new Setting(containerEl)
			.setName("Home base panel in the right sidebar")
			.addToggle(t => {
				t.setValue(this.plugin.settings.homeBase);
				t.onChange(async v => {
					this.plugin.settings.homeBase = v;
					await this.plugin.saveSettings();
					if (v) void this.plugin.showHome(true); else this.app.workspace.detachLeavesOfType(HOME_VIEW);
				});
			});

		containerEl.createEl("h2", { text: "Python" });

		new Setting(containerEl)
			.setName("Python command")
			.setDesc("Python executable the plugin runs its helper scripts with (e.g. python, python3, or an absolute path).")
			.addText(t => {
				t.setPlaceholder("python");
				t.setValue(this.plugin.settings.pythonCmd);
				t.onChange(async v => {
					this.plugin.settings.pythonCmd = v.trim();
					await this.plugin.saveSettings();
				});
			});
	}
}

// ── Dashboard View ── see operator-panel.ts (SYS-485, session 911)

// ── Processes view ──────────────────────────────────────
// Dedicated pane (own ribbon icon): the background processes and the open sessions.
// Extracted from DashboardView so the dashboard stays roadmap-focused.

/** One name for the view: its tab, its panel title, its command and the README. */
const VIEW_NAME = "Processes";
/** Memory limits, in MB: at the first a number turns yellow, at the second red. */
const ROW_MB_WARN = 300, ROW_MB_HIGH = 1000;
const TOTAL_MB_WARN = 800, TOTAL_MB_HIGH = 2000;
/** The monitor writes every few seconds; older than this and the numbers are not live. */
const STALE_AFTER_S = 15;
const LIVE_WITHIN_MS = 2 * 60 * 1000;
/** Names longer than this are likely cut off in a narrow pane, so they get a tooltip. */
const LONG_NAME = 28;
/** The process monitor's own launcher, relative to the work folder. Idempotent: it does
 *  nothing when a monitor already runs. */
const COLLECTOR_LAUNCH = ["tools/process-status-collector.py", "--daemon"];
const GROUP_NAMES: Record<string, string> = { "mcp servers": "MCP servers", "other python": "Other Python", "session scripts": "Session scripts" };
/** The three places a session can be, in the words the count line and the dot's tooltip use. */
const SESSION_STATE: Record<SessionState, string> = { attached: "open here", live: "open elsewhere", detached: "not open" };
const SESSION_STATE_TIP: Record<SessionState, string> = {
	attached: "Open in a seat in this Obsidian",
	live: "Open elsewhere: its transcript is still being written, so a seat refuses to resume it until it goes idle",
	detached: "Not open: the session is still on the list and its transcript is idle",
};

const megabytes = (mb: number): string => `${Math.round(mb).toLocaleString("en-US")} MB`;

function ramSeverity(mb: number, warn: number, high: number): string {
	if (mb >= high) return "dash-ps-ram-high";
	if (mb >= warn) return "dash-ps-ram-warn";
	return "dash-ps-ram-ok";
}

/** How long a process has run: 45s, 12m, 5.7h, 4.8d. */
function uptimeText(seconds: number): string {
	if (seconds < 60) return `${Math.round(seconds)}s`;
	if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
	if (seconds < 86400) return `${(seconds / 3600).toFixed(1)}h`;
	return `${(seconds / 86400).toFixed(1)}d`;
}

/** How long a session has sat idle, in whole units: 12m, 9h, 5d. */
function idleText(seconds: number): string {
	if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
	if (seconds < 48 * 3600) return `${Math.round(seconds / 3600)}h`;
	return `${Math.round(seconds / 86400)}d`;
}

/** "40 sec ago", "3 min ago", "2 hr ago", "5 days ago". */
function ago(seconds: number): string {
	if (seconds < 90) return `${Math.round(seconds)} sec ago`;
	if (seconds < 90 * 60) return `${Math.round(seconds / 60)} min ago`;
	if (seconds < 48 * 3600) return `${Math.round(seconds / 3600)} hr ago`;
	return `${Math.round(seconds / 86400)} days ago`;
}

const keyOf = (n: Node): string | null => n.nodeType === 1 ? (n as Element).getAttribute("data-key") : null;

/** Make `live` look like `next` without replacing a node whose shape has not changed. The
 *  view repaints on a timer; a focused button, a hovered row and selected text must outlive
 *  that. Children that all carry `data-key` are matched by key, so a row that stays in the
 *  list keeps its node even when rows are added or removed around it. Nodes carry no
 *  listeners of their own: clicks and keys are handled once, on the panel. */
function patchInto(live: Element, next: Element): void {
	for (const a of Array.from(live.attributes)) if (!next.hasAttribute(a.name)) live.removeAttribute(a.name);
	for (const a of Array.from(next.attributes)) if (live.getAttribute(a.name) !== a.value) live.setAttribute(a.name, a.value);
	const was = Array.from(live.childNodes), now = Array.from(next.childNodes);
	if (now.length > 0 && was.length > 0 && now.every(n => keyOf(n) !== null) && was.every(n => keyOf(n) !== null)) {
		const old = new Map(was.map(n => [keyOf(n), n as Element]));
		const kept = new Set(now.map(keyOf));
		let at: ChildNode | null = live.firstChild;
		for (const n of now) {
			while (at && !kept.has(keyOf(at))) at = at.nextSibling;
			const match = old.get(keyOf(n));
			if (match && match.nodeName === n.nodeName) {
				old.delete(keyOf(n));
				patchInto(match, n as Element);
				if (match === at) at = at.nextSibling;
				else live.insertBefore(match, at);
			} else {
				live.insertBefore(n, at);
			}
		}
		for (const gone of old.values()) gone.remove();
		return;
	}
	const same = was.length === now.length && was.every((n, i) => n.nodeType === now[i].nodeType && n.nodeName === now[i].nodeName);
	if (!same) { live.replaceChildren(...now); return; }
	was.forEach((n, i) => {
		if (n.nodeType === 1) patchInto(n as Element, now[i] as Element);
		else if (n.nodeValue !== now[i].nodeValue) n.nodeValue = now[i].nodeValue;
	});
}

class ProcessStatusView extends ItemView {
	private plugin: DashboardPlugin;
	private timer: ReturnType<typeof setInterval> | null = null;
	private panelEl: HTMLElement | null = null;
	private sessEl: HTMLElement | null = null;
	/** Open group rows, keyed by label minus its "(N)" count so a changing count
	 *  doesn't collapse the group on the next refresh. */
	private expandedGroups = new Set<string>();
	/** What the two panels show now. A click reads its row from here, not from a closure,
	 *  so a row that was patched in place always acts on the data it displays. */
	private payload: ProcessStatusPayload | null = null;
	private sessRows: SessionRow[] = [];

	constructor(leaf: WorkspaceLeaf, plugin: DashboardPlugin) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string { return PROCESS_VIEW_TYPE; }
	getDisplayText(): string { return VIEW_NAME; }
	getIcon(): string { return PROCESS_ICON; }

	async onOpen(): Promise<void> {
		this.navigation = false;
		this.contentEl.addClass("vault-process-status-view");
		this.panelEl = this.contentEl.createDiv({ cls: "dash-process-status" });
		this.sessEl = this.contentEl.createDiv({ cls: "dash-process-status dash-sessions" });
		for (const el of [this.panelEl, this.sessEl]) {
			el.addEventListener("click", (ev) => this.act(ev));
			el.addEventListener("keydown", (ev) => {
				// A group row is a div with role="button": give it the keys a button has.
				if (ev.key !== "Enter" && ev.key !== " ") return;
				if (!(ev.target instanceof HTMLElement) || ev.target.getAttribute("role") !== "button") return;
				ev.preventDefault();
				this.act(ev);
			});
		}
		await this.refresh();
		this.timer = setInterval(() => this.refresh(), PROCESS_STATUS_REFRESH_MS);
	}

	async onClose(): Promise<void> {
		if (this.timer) clearInterval(this.timer);
	}

	private async refresh(): Promise<void> {
		await this.renderProcesses();
		await this.renderSessions();
	}

	/** Put a freshly built panel on screen by patching the live one. If the focused control
	 *  had to be replaced (its row changed shape), focus goes to its replacement. */
	private commit(live: HTMLElement, next: HTMLElement): void {
		const doc = live.ownerDocument;
		const held = doc.activeElement instanceof HTMLElement && live.contains(doc.activeElement) ? doc.activeElement : null;
		const focusKey = held?.getAttribute("data-focus") ?? null;
		for (const cls of Array.from(live.classList)) next.classList.add(cls);
		patchInto(live, next);
		if (held && !held.isConnected && focusKey) {
			for (const el of Array.from(live.querySelectorAll<HTMLElement>("[data-focus]"))) {
				if (el.getAttribute("data-focus") === focusKey) { el.focus({ preventScroll: true }); break; }
			}
		}
	}

	/** One handler for every control in the two panels. */
	private act(ev: Event): void {
		if (!(ev.target instanceof Element)) return;
		const el = ev.target.closest<HTMLElement>("[data-act]");
		if (!el || (el instanceof HTMLButtonElement && el.disabled)) return;
		const id = el.dataset.id ?? "";
		const proc = () => this.payload?.processes.find(p => p.label === id);
		const sess = () => this.sessRows.find(r => r.num === id);
		switch (el.dataset.act) {
			case "group":
				if (this.expandedGroups.has(id)) this.expandedGroups.delete(id);
				else this.expandedGroups.add(id);
				void this.renderProcesses();
				break;
			case "launch": { const p = proc(); if (p) this.launch(p.label, p.launch); break; }
			case "restart": { const p = proc(); if (p) this.launch(p.label, p.restart); break; }
			case "collector": this.launch("the process monitor", COLLECTOR_LAUNCH); break;
			case "resume": { const r = sess(); if (r && r.uuid && r.resumable) this.resumeInSeat(r.uuid, r.num); break; }
			case "copy": { const r = sess(); if (r) this.copyText(r.uuid, `the id of session ${r.num}`); break; }
		}
	}

	/** A status line or an empty state: a dot, the words, an optional button. "alert" is a red
	 *  dot; "stale" is a red dot and red words; "quiet" is muted words and no dot. */
	private notice(parent: HTMLElement, text: string, tone: "alert" | "stale" | "quiet", button?: { text: string; act: string; label: string }): void {
		const line = parent.createDiv({ cls: `dash-ps-notice is-${tone}` });
		line.createSpan({ cls: tone === "quiet" ? "dash-ps-dot dash-ps-dot-none" : "dash-ps-dot dash-ps-dot-alert", attr: { "aria-hidden": "true" } });
		line.createSpan({ cls: "dash-ps-notice-text", text });
		if (button) {
			line.createEl("button", { cls: "dash-ps-btn", text: button.text,
				attr: { type: "button", "data-act": button.act, "data-focus": button.act, "aria-label": button.label } });
		}
	}

	private async renderProcesses(): Promise<void> {
		if (!this.panelEl || !this.panelEl.isConnected) return;
		let payload: ProcessStatusPayload | null = null;
		try {
			const raw = await this.app.vault.adapter.read(processStatusFile());
			payload = JSON.parse(raw);
		} catch (_) {
			// File missing or unreadable: the panel says so and offers to start the monitor.
		}
		this.payload = payload;
		const el = this.panelEl.ownerDocument.createElement("div");
		this.buildProcesses(el, payload);
		this.commit(this.panelEl, el);
	}

	private buildProcesses(el: HTMLElement, payload: ProcessStatusPayload | null): void {
		const header = el.createDiv({ cls: "dash-ps-header" });
		const left = header.createDiv({ cls: "dash-ps-header-left" });
		const titleIcon = left.createSpan({ cls: "dash-ps-title-icon" });
		setIcon(titleIcon, "activity");
		left.createEl("h2", { text: VIEW_NAME });

		// The command the button runs is its tooltip, for the day it has to be typed by hand.
		const command = `python ${COLLECTOR_LAUNCH.join(" ")}`;
		if (!payload) {
			this.notice(el, "The process monitor is not running", "alert",
				{ text: "Start", act: "collector", label: `Start the process monitor: ${command}` });
			return;
		}

		const restart = { text: "Restart", act: "collector", label: `Restart the process monitor: ${command}` };
		if (payload.error) {
			this.notice(el, "The process monitor could not read the process list", "alert", restart);
			el.createDiv({ cls: "dash-ps-raw", text: payload.error });
			return;
		}

		// The total takes the same yellow and red as a row, at its own limits.
		const total = payload.total_ram_mb ?? 0;
		header.createSpan({ text: `Total ${megabytes(total)}`, cls: `dash-ps-total ${ramSeverity(total, TOTAL_MB_WARN, TOTAL_MB_HIGH)}` });

		// The numbers below are old: say how old, in red, and offer the fix.
		const age = Date.now() / 1000 - payload.collected_at;
		if (age > STALE_AFTER_S) this.notice(el, `Last update ${ago(age)}`, "stale", restart);

		const table = el.createDiv({ cls: "dash-ps-table" });
		const head = table.createDiv({ cls: "dash-ps-row dash-ps-head", attr: { "data-key": "head" } });
		head.createSpan({ text: "Process" });
		head.createSpan({ text: "PID", cls: "dash-ps-pid dash-ps-num" });
		head.createSpan({ text: "Memory", cls: "dash-ps-num" });
		head.createSpan({ text: "Port", cls: "dash-ps-port dash-ps-num" });
		head.createSpan({ text: "Uptime", cls: "dash-ps-num" });

		const numbers = (row: HTMLElement, pid: number | null, mb: number | null, port: number | null, listening: boolean | null, uptime: number | null) => {
			row.createSpan({ text: pid != null ? String(pid) : "", cls: "dash-ps-pid dash-ps-num" });
			row.createSpan({ text: mb != null ? megabytes(mb) : "", cls: mb != null ? `dash-ps-ram ${ramSeverity(mb, ROW_MB_WARN, ROW_MB_HIGH)}` : "dash-ps-ram" });
			// A port that answers has a green dot beside it; one that does not, a red ring.
			const portEl = row.createSpan({ cls: "dash-ps-port dash-ps-num" });
			if (port != null) {
				portEl.createSpan({ text: String(port) });
				portEl.createSpan({ cls: `dash-ps-port-indicator ${listening ? "dash-ps-port-up" : "dash-ps-port-down"}`,
					attr: { "aria-label": listening ? "Answering" : "Not answering" } });
			}
			row.createSpan({ text: uptime != null ? uptimeText(uptime) : "", cls: "dash-ps-uptime dash-ps-num" });
		};

		const seen = new Set<string>();
		for (const p of payload.processes) {
			const isDup = p.label.includes("(dup)");
			const kids = p.children || [];
			const isGroup = kids.length > 0;
			const groupKey = p.label.replace(/\s*\(\d+\)$/, "");
			const open = isGroup && this.expandedGroups.has(groupKey);
			const name = isGroup ? GROUP_NAMES[groupKey] ?? groupKey : p.label.replace(/\s*\(dup\)/, "");
			const portDown = p.status === "running" && p.port != null && p.port_listening === false;
			// A word beside the name says what the color means.
			const note = isGroup ? `${kids.length} ${kids.length === 1 ? "process" : "processes"}`
				: p.status === "stopped" ? "Stopped"
				: isDup ? "Duplicate"
				: portDown ? "Port not answering" : "";
			let key = `p:${groupKey}`;
			while (seen.has(key)) key += "+";
			seen.add(key);

			const row = table.createDiv({ cls: isGroup ? "dash-ps-row dash-ps-group" : "dash-ps-row", attr: { "data-key": key } });
			const labelEl = row.createDiv({ cls: "dash-ps-label" });
			if (isGroup) {
				const chev = labelEl.createSpan({ cls: "dash-ps-chevron" });
				setIcon(chev, open ? "chevron-down" : "chevron-right");
				row.setAttr("role", "button");
				row.setAttr("tabindex", "0");
				row.setAttr("aria-expanded", String(open));
				row.setAttr("data-act", "group");
				row.setAttr("data-id", groupKey);
				row.setAttr("data-focus", `group:${groupKey}`);
			} else {
				// Green running, grey stopped, red for a duplicate.
				labelEl.createSpan({ cls: `dash-ps-dot dash-ps-dot-${p.status}${isDup ? "-dup" : ""}`, attr: { "aria-hidden": "true" } });
			}
			const nameEl = labelEl.createSpan({ cls: "dash-ps-name", text: name });
			if (name.length > LONG_NAME) nameEl.setAttr("aria-label", name);
			// A group's count is membership, not duplication: only a doubled process gets the red count.
			if (!isGroup && !isDup && (p.instance_count ?? 1) > 1) {
				labelEl.createSpan({ cls: "dash-ps-instance-count", text: `×${p.instance_count}`, attr: { "aria-label": `${p.instance_count} running` } });
			}
			if (note) labelEl.createSpan({ cls: "dash-ps-note", text: note });

			numbers(row, p.pid, p.ram_mb, p.port, p.port_listening, p.uptime_seconds);

			// Start and Restart sit in the row's last column; a narrow pane puts them under the name.
			const canLaunch = p.status === "stopped" && !!p.launch?.length;
			const canRestart = p.status === "running" && !!p.restart?.length;
			if (canLaunch || canRestart) {
				const act = canLaunch ? "launch" : "restart";
				const argv = (canLaunch ? p.launch : p.restart) ?? [];
				row.createDiv({ cls: "dash-ps-actions" }).createEl("button", { cls: "dash-ps-btn", text: canLaunch ? "Start" : "Restart",
					attr: { type: "button", "data-act": act, "data-id": p.label, "data-focus": `${act}:${p.label}`,
						"aria-label": `${canLaunch ? "Start" : "Restart"} ${name}: python ${argv.join(" ")}` } });
			}

			if (!open) continue;
			for (const c of kids) {
				const crow = table.createDiv({ cls: "dash-ps-row dash-ps-child", attr: { "data-key": `c:${groupKey}:${c.pid}` } });
				const cl = crow.createDiv({ cls: "dash-ps-label" });
				cl.createSpan({ cls: "dash-ps-name", text: c.script, attr: { "aria-label": c.script } });
				// The session that started it, when one did.
				if (c.session) cl.createSpan({ cls: "dash-ps-note", text: `Session ${c.session.replace(/^s/, "")}` });
				numbers(crow, c.pid, c.ram_mb, null, null, c.uptime_seconds);
			}
		}
	}

	/** Run a launcher: a row's own (collector-declared, idempotent) or the process monitor's.
	 *  Detached so a slow start never blocks the renderer; the next refresh shows the result.
	 *  argv[0] is relative to the work folder, or `{plugin}/...` for a script that ships
	 *  inside this plugin (the phone server's launcher). VAULT_PATH rides along for either. */
	private launch(name: string, argv: string[] | null | undefined): void {
		if (!argv?.length) return;
		const host = this.plugin.remoteHost();
		const script = argv[0].startsWith("{plugin}/") ? `${host.pluginDir}/${argv[0].slice(9)}` : `${host.claudeDir}/${argv[0]}`;
		try {
			const child = spawn(host.pythonCmd, [script, ...argv.slice(1)],
				{ cwd: host.claudeDir, detached: true, stdio: "ignore", windowsHide: true,
				  env: { ...process.env, VAULT_PATH: host.vaultPath } });
			child.unref();
			new Notice(`Starting ${name}`);
		} catch (e) {
			// The whole error goes to the console; the notice carries its first line and stays longer.
			console.error(`vault-dashboard: could not start ${name}`, e);
			const why = String(e instanceof Error ? e.message : e).split("\n")[0].slice(0, 120);
			new Notice(`Could not start ${name}: ${why}`, 8000);
		}
	}

	// ── Sessions (lives in this view, beside the process table) ───
	// Every session the registry holds open, with where it is: open in a seat
	// in this Obsidian, open somewhere else (its transcript is still being
	// written), or not open. Every row offers Resume and Copy id, nothing else.
	// The two-writer guard lives where it is authoritative: workspace-shell's pane
	// controller re-checks the transcript at spawn time and refuses to resume
	// a session whose transcript is still advancing. Gating it here too only hid the
	// button from a wedged seat, the one case that needs it most.
	// Closed sessions are history and are deliberately not listed.

	private async renderSessions(): Promise<void> {
		if (!this.sessEl || !this.sessEl.isConnected) return;
		let registry: SessionRegistry | null = null;
		try {
			const raw = await this.app.vault.adapter.read(sessionRegistryFile());
			registry = JSON.parse(raw);
		} catch (_) {
			// Registry missing or unreadable
		}
		const el = this.sessEl.ownerDocument.createElement("div");
		this.buildSessions(el, registry);
		this.commit(this.sessEl, el);
	}

	private buildSessions(el: HTMLElement, registry: SessionRegistry | null): void {
		this.sessRows = [];
		const header = el.createDiv({ cls: "dash-ps-header" });
		const left = header.createDiv({ cls: "dash-ps-header-left" });
		const titleIcon = left.createSpan({ cls: "dash-ps-title-icon" });
		setIcon(titleIcon, "terminal");
		left.createEl("h2", { text: "Sessions" });

		if (!registry || !registry.sessions) {
			this.notice(el, "The session list could not be read", "alert");
			return;
		}

		const attached = this.attachedUuids();
		const rows: SessionRow[] = this.sessRows;
		for (const [num, s] of Object.entries(registry.sessions)) {
			if ((s.status ?? "active") !== "active") continue;
			const leaf = s.uuid ? attached.get(s.uuid) : undefined;
			const idleMs = this.transcriptIdleMs(s.jsonl);
			// A transcript written in the last 2 minutes has a live writer.
			const state: SessionState = leaf ? "attached" : idleMs !== null && idleMs < LIVE_WITHIN_MS ? "live" : "detached";
			rows.push({
				num, uuid: s.uuid, state, leaf,
				focus: (s.focus ?? "").trim(),
				zone: (s.write_zone ?? "").trim(),
				date: s.date ?? "",
				idleMs,
				resumable: idleMs !== null,
			});
		}
		const rank: Record<SessionState, number> = { attached: 0, live: 1, detached: 2 };
		rows.sort((a, b) => rank[a.state] - rank[b.state] || Number(b.num) - Number(a.num));

		if (rows.length === 0) {
			this.notice(el, "No open sessions", "quiet");
			return;
		}

		// The count line doubles as the key to the dots: each count carries its dot.
		const summary = header.createDiv({ cls: "dash-ps-total dash-sess-summary" });
		for (const st of ["attached", "live", "detached"] as const) {
			const item = summary.createSpan({ cls: "dash-sess-key", attr: { "aria-label": SESSION_STATE_TIP[st] } });
			item.createSpan({ cls: `dash-ps-dot dash-sess-dot-${st}`, attr: { "aria-hidden": "true" } });
			item.createSpan({ text: `${rows.filter(r => r.state === st).length} ${SESSION_STATE[st]}` });
		}

		const table = el.createDiv({ cls: "dash-ps-table dash-sess-table" });
		const head = table.createDiv({ cls: "dash-ps-row dash-ps-head", attr: { "data-key": "head" } });
		head.createSpan({ text: "Session" });
		head.createSpan({ text: "Focus" });
		head.createSpan({ text: "Writes to", cls: "dash-sess-zone" });
		head.createSpan({ text: "Idle", cls: "dash-sess-idle dash-ps-num" });
		head.createSpan({ text: "Date", cls: "dash-sess-date dash-ps-num" });
		head.createSpan({ cls: "dash-ps-actions" });

		for (const r of rows) {
			const row = table.createDiv({ cls: "dash-ps-row", attr: { "data-key": `s:${r.num}` } });
			// Green open here, yellow open elsewhere, grey not open. The session id is the name's tooltip.
			const labelEl = row.createDiv({ cls: "dash-ps-label" });
			labelEl.createSpan({ cls: `dash-ps-dot dash-sess-dot-${r.state}`, attr: { "aria-label": SESSION_STATE_TIP[r.state] } });
			labelEl.createSpan({ cls: "dash-ps-name", text: `s${r.num}`, attr: { "aria-label": r.uuid || "This session has no id" } });

			// Focus and zone cut off with an ellipsis; the whole text is the cell's tooltip.
			const hasTask = !!r.focus && r.focus !== "TBD (awaiting user task)";
			const focusEl = row.createSpan({ cls: hasTask ? "dash-sess-focus" : "dash-sess-focus is-empty", text: hasTask ? r.focus : "No task yet" });
			if (hasTask) focusEl.setAttr("aria-label", r.focus);
			const zoneEl = row.createSpan({ cls: "dash-sess-zone", text: r.zone });
			if (r.zone) zoneEl.setAttr("aria-label", r.zone);
			// Time since the transcript was last written, then the date the session opened.
			const idle = r.idleMs === null ? "" : r.idleMs < LIVE_WITHIN_MS ? "now" : idleText(r.idleMs / 1000);
			row.createSpan({ cls: "dash-sess-idle dash-ps-num", text: idle });
			row.createSpan({ cls: "dash-sess-date dash-ps-num", text: r.date });

			const actions = row.createDiv({ cls: "dash-ps-actions" });
			const canResume = !!r.uuid && r.resumable;
			const resumeTip = !r.uuid ? "This session has no id"
				: !r.resumable ? "No transcript found, nothing to resume"
				: r.state === "attached" ? "Open in a new seat. If the old seat is stuck, close it or end its process first, so it cannot come back as a second writer"
				: r.state === "live" ? "Open in a seat. The seat refuses while the transcript is still being written: two writers corrupt it"
				: "Open this session in a seat";
			const btn = actions.createEl("button", { cls: "dash-ps-btn dash-sess-resume-btn", text: "Resume",
				attr: { type: "button", "data-act": "resume", "data-id": r.num, "data-focus": `resume:${r.num}`, "aria-label": resumeTip } });
			btn.disabled = !canResume;
			const copyBtn = actions.createEl("button", { cls: "dash-ps-btn is-quiet", text: "Copy id",
				attr: { type: "button", "data-act": "copy", "data-id": r.num, "data-focus": `copy:${r.num}`, "aria-label": r.uuid ? `Copy ${r.uuid}` : "This session has no id" } });
			copyBtn.disabled = !r.uuid;
		}
	}

	/** UUID → leaf for every terminal pane open in this Obsidian, pop-out
	 *  windows included. This is what tells "open here" from "open elsewhere":
	 *  both have a fresh transcript. */
	private attachedUuids(): Map<string, WorkspaceLeaf> {
		const map = new Map<string, WorkspaceLeaf>();
		for (const leaf of this.app.workspace.getLeavesOfType(WS_SHELL_VIEW_TYPE)) {
			const uuid = (leaf.view as any)?.getSessionUuid?.();
			if (uuid) map.set(uuid, leaf);
		}
		return map;
	}

	private copyText(text: string, what: string): void {
		if (!text) return;
		const done = () => new Notice(`Copied ${what}`, 1800);
		const fail = () => new Notice("Could not copy: the clipboard is not available");
		if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(done, fail);
		else fail();
	}

	/** Milliseconds since a session's transcript was last written; null when the file is
	 *  gone. Under 2 minutes means a live writer owns it (two writers on one transcript
	 *  corrupt it). This only labels the row: workspace-shell's pane controller re-checks
	 *  at spawn time and is the authoritative guard. */
	private transcriptIdleMs(jsonl?: string): number | null {
		if (!jsonl) return null;
		try {
			const fs = require("fs") as typeof import("fs");
			return Math.max(0, Date.now() - fs.statSync(jsonl).mtimeMs);
		} catch {
			return null;
		}
	}

	private resumeInSeat(uuid: string, num: string): void {
		const ws = (this.app as any).plugins?.getPlugin?.("workspace-shell");
		if (!ws?.openResumedSeat) {
			new Notice("Could not open a seat: turn on the Workspace Shell plugin in Settings, Community plugins", 8000);
			return;
		}
		void ws.openResumedSeat(uuid);
		new Notice(`Opening session ${num} in a seat`, 2000);
	}
}
