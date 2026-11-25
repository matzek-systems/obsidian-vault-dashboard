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

/** workspace-shell's own view type. Used to tell an "attached" session (a seat
 *  in this Obsidian owns it) from one that is merely live in another terminal. */
const WS_SHELL_VIEW_TYPE = "workspace-shell";

type SessionState = "attached" | "live" | "detached";

interface SessionRow {
	num: string;
	uuid: string;
	state: SessionState;
	focus: string;
	zone: string;
	date: string;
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
		this.addRibbonIcon(PROCESS_ICON, "Open Process Status", () => this.activateProcessStatus());
		this.addCommand({ id: "open-process-status", name: "Open Process Status", callback: () => this.activateProcessStatus() });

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
				text: "Auto mode — all active roadmaps, busiest first.",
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

// ── Process Status View ─────────────────────────────────
// Dedicated pane (own ribbon icon) for the live process monitor.
// Extracted from DashboardView so the dashboard stays roadmap-focused.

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
	getDisplayText(): string { return "Process Status"; }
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
			case "launch": { const p = proc(); if (p) this.launchProcess(p); break; }
			case "restart": { const p = proc(); if (p) this.launchProcess({ ...p, launch: p.restart }); break; }
			case "resume": { const r = sess(); if (r && r.uuid && r.resumable) this.resumeInSeat(r.uuid, r.num); break; }
			case "copy": { const r = sess(); if (r) this.copyText(r.uuid, `s${r.num} uuid`); break; }
		}
	}

	private async renderProcesses(): Promise<void> {
		if (!this.panelEl || !this.panelEl.isConnected) return;
		let payload: ProcessStatusPayload | null = null;
		try {
			const raw = await this.app.vault.adapter.read(processStatusFile());
			payload = JSON.parse(raw);
		} catch (_) {
			// File missing or unreadable — render an empty stub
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
		left.createEl("h2", { text: "Processes" });

		if (!payload) {
			el.createEl("p", {
				text: "Status file missing. Run: python tools/process-status-collector.py --daemon",
				cls: "dash-empty",
			});
			return;
		}

		if (payload.error) {
			el.createEl("p", { text: `Collector error: ${payload.error}`, cls: "dash-empty" });
			return;
		}

		const total = payload.total_ram_mb ?? 0;
		header.createEl("span", {
			text: `${total.toFixed(0)} MB`,
			cls: `dash-ps-total ${this.ramSeverity(total, 800, 2000)}`,
		});

		const stale = (Date.now() / 1000) - payload.collected_at > 15;
		if (stale) {
			header.createEl("span", {
				text: "stale",
				cls: "dash-ps-stale-badge",
			});
		}

		const table = el.createDiv({ cls: "dash-ps-table" });
		const head = table.createDiv({ cls: "dash-ps-row dash-ps-head", attr: { "data-key": "head" } });
		head.createEl("span", { text: "process" });
		head.createEl("span", { text: "pid", cls: "dash-ps-pid" });
		head.createEl("span", { text: "ram", cls: "dash-ps-ram" });
		head.createEl("span", { text: "port", cls: "dash-ps-port" });
		head.createEl("span", { text: "uptime" });

		for (const p of payload.processes) {
			const isDup = p.label.includes("(dup)");
			const kids = p.children || [];
			const isGroup = kids.length > 0;
			const groupKey = p.label.replace(/\s*\(\d+\)$/, "");
			const open = isGroup && this.expandedGroups.has(groupKey);
			const rowCls = `dash-ps-row dash-ps-${p.status}${isDup ? " dash-ps-dup-row" : ""}${isGroup ? " dash-ps-group" : ""}`;
			const row = table.createDiv({ cls: rowCls, attr: { "data-key": `p:${groupKey}` } });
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
				const dot = labelEl.createSpan({ cls: `dash-ps-dot dash-ps-dot-${p.status}${isDup ? "-dup" : ""}` });
				dot.textContent = "•";
			}
			labelEl.createEl("span", { text: p.label });
			// A group's count is membership, not duplication: only real dup-prone rows get the red badge.
			if (!isGroup && p.instance_count && p.instance_count > 1 && !isDup) {
				labelEl.createEl("span", {
					text: `×${p.instance_count}`,
					cls: "dash-ps-instance-count",
				});
			}

			row.createEl("span", { text: p.pid != null ? String(p.pid) : "—", cls: "dash-ps-pid" });

			const ramText = p.ram_mb != null ? `${Math.round(p.ram_mb)} MB` : "—";
			row.createEl("span", {
				text: ramText,
				cls: `dash-ps-ram ${p.ram_mb != null ? this.ramSeverity(p.ram_mb, 300, 1000) : ""}`,
			});

			const portEl = row.createDiv({ cls: "dash-ps-port" });
			if (p.port == null) {
				portEl.createEl("span", { text: "—" });
			} else {
				portEl.createEl("span", { text: String(p.port) });
				const listenCls = p.port_listening ? "dash-ps-port-up" : "dash-ps-port-down";
				const indicator = portEl.createSpan({ cls: `dash-ps-port-indicator ${listenCls}` });
				indicator.textContent = p.port_listening ? "●" : "○";
			}

			row.createEl("span", {
				text: this.formatUptime(p.uptime_seconds),
				cls: "dash-ps-uptime",
			});
			// Launch / Restart get their own line under the row: inside the
			// uptime cell they crowded the numbers and misaligned the column.
			const canLaunch = p.status === "stopped" && !!p.launch?.length;
			const canRestart = p.status === "running" && !!p.restart?.length;
			if (canLaunch || canRestart) {
				const actions = row.createDiv({ cls: "dash-ps-row-actions" });
				if (canLaunch) {
					const btn = actions.createEl("button", { text: "Launch", cls: "dash-ps-launch",
						attr: { "data-act": "launch", "data-id": p.label, "data-focus": `launch:${p.label}` } });
					btn.title = `python ${p.launch!.join(" ")}`;
				}
				if (canRestart) {
					const btn = actions.createEl("button", { text: "Restart", cls: "dash-ps-launch",
						attr: { "data-act": "restart", "data-id": p.label, "data-focus": `restart:${p.label}` } });
					btn.title = `python ${p.restart!.join(" ")}`;
				}
			}

			if (open) {
				for (const c of kids) {
					const crow = table.createDiv({ cls: "dash-ps-row dash-ps-running dash-ps-child", attr: { "data-key": `c:${groupKey}:${c.pid}` } });
					const cl = crow.createDiv({ cls: "dash-ps-label" });
					cl.createEl("span", { text: c.script });
					cl.title = c.script;
					crow.createEl("span", { text: String(c.pid), cls: "dash-ps-pid" });
					crow.createEl("span", {
						text: c.ram_mb != null ? `${Math.round(c.ram_mb)} MB` : "—",
						cls: `dash-ps-ram ${c.ram_mb != null ? this.ramSeverity(c.ram_mb, 300, 1000) : ""}`,
					});
					// The port column carries the owning session: children never listen.
					crow.createEl("span", { text: c.session || "—", cls: "dash-ps-session" });
					crow.createEl("span", { text: this.formatUptime(c.uptime_seconds), cls: "dash-ps-uptime" });
				}
			}
		}
	}

	/** Run a stopped row's launcher (collector-declared, idempotent). Detached so a
	 *  slow --ensure (Tailscale wake-up) never blocks the renderer; the next refresh
	 *  flips the row to running once the port answers. */
	private launchProcess(p: ProcessEntry): void {
		const argv = p.launch || [];
		if (!argv.length) return;
		const host = this.plugin.remoteHost();
		const py = host.pythonCmd;
		// argv[0] is relative to the Claude dir, or `{plugin}/...` for a script that ships inside
		// this plugin (the phone server's launcher). VAULT_PATH rides along for either.
		const script = argv[0].startsWith("{plugin}/") ? `${host.pluginDir}/${argv[0].slice(9)}` : `${host.claudeDir}/${argv[0]}`;
		try {
			const child = spawn(py, [script, ...argv.slice(1)],
				{ cwd: host.claudeDir, detached: true, stdio: "ignore", windowsHide: true,
				  env: { ...process.env, VAULT_PATH: host.vaultPath } });
			child.unref();
			new Notice(`launching ${p.label}`);
		} catch (e: any) {
			new Notice(`${p.label} launch failed: ${String(e?.message || e).slice(0, 160)}`);
		}
	}

	// ── Sessions (lives in this view, beside the process table) ───
	// Absorbed from workspace-shell's right-sidebar Sessions panel, which is
	// retired: sessions and processes belong in one tab. The state dot is
	// informational (attached / live / detached); every open row offers
	// resume + uuid, nothing else. The
	// two-writer guard lives where it is authoritative: workspace-shell's pane
	// controller re-checks the transcript at spawn time and refuses to resume
	// a session whose JSONL is still advancing. Gating it here too only hid the
	// button from a wedged-but-attached seat, the one case that needs it most.
	// /close-stamped sessions are history and are deliberately not listed.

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
			el.createEl("p", { text: "Session registry not found.", cls: "dash-empty" });
			return;
		}

		const attached = this.attachedUuids();
		const rows: SessionRow[] = this.sessRows;
		for (const [num, s] of Object.entries(registry.sessions)) {
			if ((s.status ?? "active") !== "active") continue;
			const leaf = s.uuid ? attached.get(s.uuid) : undefined;
			const freshness = this.jsonlFreshness(s.jsonl);
			const state: SessionState = leaf ? "attached" : freshness === "live" ? "live" : "detached";
			rows.push({
				num, uuid: s.uuid, state, leaf,
				focus: (s.focus ?? "").trim(),
				zone: (s.write_zone ?? "").trim(),
				date: s.date ?? "",
				resumable: freshness !== "gone",
			});
		}
		const rank: Record<SessionState, number> = { attached: 0, live: 1, detached: 2 };
		rows.sort((a, b) => rank[a.state] - rank[b.state] || Number(b.num) - Number(a.num));

		const tally = (st: SessionState) => rows.filter(r => r.state === st).length;
		header.createEl("span", {
			text: `${tally("attached")} attached · ${tally("live")} live · ${tally("detached")} detached`,
			cls: "dash-ps-total dash-sess-summary",
		});

		if (rows.length === 0) {
			el.createEl("p", { text: "No open sessions.", cls: "dash-empty" });
			return;
		}

		const table = el.createDiv({ cls: "dash-ps-table dash-sess-table" });
		const head = table.createDiv({ cls: "dash-ps-row dash-ps-head", attr: { "data-key": "head" } });
		head.createEl("span", { text: "session" });
		head.createEl("span", { text: "focus" });
		head.createEl("span", { text: "write zone", cls: "dash-sess-zone" });
		head.createEl("span", { text: "date" });
		head.createEl("span", { text: "", cls: "dash-sess-actions" });

		for (const r of rows) {
			const row = table.createDiv({ cls: `dash-ps-row dash-ps-running dash-sess-row-${r.state}`, attr: { "data-key": `s:${r.num}` } });
			const labelEl = row.createDiv({ cls: "dash-ps-label" });
			const dot = labelEl.createSpan({ cls: `dash-ps-dot dash-sess-dot-${r.state}` });
			dot.textContent = "•";
			dot.title = r.state === "attached"
				? "Open in a seat in this Obsidian"
				: r.state === "live"
					? "Transcript advancing under another writer — the seat refuses a resume until it goes idle"
					: "Registry-open, transcript idle";
			const nameEl = labelEl.createEl("span", { text: `s${r.num}` });
			nameEl.title = r.uuid || "no uuid on this registry row";

			const isIdle = !r.focus || r.focus === "TBD (awaiting user task)";
			row.createEl("span", {
				text: isIdle ? "—" : r.focus,
				cls: `dash-sess-focus${isIdle ? " dash-sess-idle" : ""}`,
			});
			row.createEl("span", { text: r.zone || "—", cls: "dash-sess-zone" });
			row.createEl("span", { text: r.date || "—", cls: "dash-ps-uptime" });

			const actions = row.createDiv({ cls: "dash-sess-actions" });
			const btn = actions.createEl("button", { cls: "dash-sess-btn dash-sess-resume-btn", text: "resume",
				attr: { "data-act": "resume", "data-id": r.num, "data-focus": `resume:${r.num}` } });
			if (!r.uuid || !r.resumable) {
				btn.disabled = true;
				btn.title = r.uuid ? "Transcript not found — nothing to resume" : "No uuid on this registry row";
			} else {
				btn.title = r.state === "live"
					? "Reopen in a seat. If the transcript is still advancing the seat refuses (two writers corrupt a session JSONL)."
					: r.state === "attached"
						? "Reopen in a new seat. If the old seat is wedged, close it (or taskkill its claude) so it can't come back as a second writer."
						: "Reopen this session in a workspace-shell seat (claude --resume)";
			}

			const uuidBtn = actions.createEl("button", { cls: "dash-sess-btn", text: "uuid",
				attr: { "data-act": "copy", "data-id": r.num, "data-focus": `copy:${r.num}` } });
			uuidBtn.disabled = !r.uuid;
			uuidBtn.title = r.uuid ? `Copy ${r.uuid}` : "No uuid on this registry row";
		}
	}

	/** UUID → leaf for every terminal pane open in this Obsidian, pop-out
	 *  windows included. This is what makes "attached" distinguishable from
	 *  "live elsewhere" — both have a fresh transcript. */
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
		const fail = () => new Notice("Copy failed", 1800);
		if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(done, fail);
		else fail();
	}

	/** Classify a session's JSONL freshness. <2 min mtime = a live writer owns
	 *  it (two writers on one JSONL corrupt the transcript). UX-level gating
	 *  only — workspace-shell's pane controller re-checks at spawn time and is
	 *  the authoritative guard. */
	private jsonlFreshness(jsonl?: string): "live" | "stale" | "gone" {
		if (!jsonl) return "gone";
		try {
			const fs = require("fs") as typeof import("fs");
			const mtime = fs.statSync(jsonl).mtimeMs;
			return Date.now() - mtime < 2 * 60 * 1000 ? "live" : "stale";
		} catch {
			return "gone";
		}
	}

	private resumeInSeat(uuid: string, num: string): void {
		const ws = (this.app as any).plugins?.getPlugin?.("workspace-shell");
		if (!ws?.openResumedSeat) {
			new Notice("Workspace Shell plugin is not enabled — can't open a seat.");
			return;
		}
		void ws.openResumedSeat(uuid);
		new Notice(`Resuming session ${num} in a seat`, 2000);
	}

	private ramSeverity(mb: number, warn: number, high: number): string {
		if (mb >= high) return "dash-ps-ram-high";
		if (mb >= warn) return "dash-ps-ram-warn";
		return "dash-ps-ram-ok";
	}

	private formatUptime(seconds: number | null): string {
		if (seconds == null) return "—";
		if (seconds < 60) return `${Math.round(seconds)}s`;
		if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
		if (seconds < 86400) return `${(seconds / 3600).toFixed(1)}h`;
		return `${(seconds / 86400).toFixed(1)}d`;
	}
}
