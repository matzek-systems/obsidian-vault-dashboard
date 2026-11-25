// ── Pure render helpers (SYS-485, session 911) ───────────────────────
// No Obsidian imports here, on purpose: everything in src/render/ is a pure
// function from data to an HTML string, importable from plain Node so
// tools/render-preview.mjs can bundle + screenshot it without an Obsidian
// runtime. Obsidian-specific glue (event wiring, file reads, hover cards
// that touch a real document) stays in operator-panel.ts / wi-card.ts /
// session-hover.ts / hover-card.ts.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Any = any;

export const esc = (s: unknown): string =>
	String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] as string));

export const actTxt = (m: number): string => (m < 60 ? `${m}m` : `${Math.floor(m / 60)}h`);

/** Lucide icons (the set Obsidian ships) as inline SVG path data, for this
 *  import-free layer. Size and stroke live in styles.css (`.vd-ic`); the icon
 *  takes the color of its text. */
const ICONS: Record<string, string> = {
	"arrow-right": "M5 12h14M12 5l7 7-7 7",
	check: "M20 6 9 17l-5-5",
	copy: "M10 8h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H10a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2zM4 16a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2",
	pencil: "M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5ZM15 5l4 4",
	"refresh-cw": "M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8M21 3v5h-5M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16M8 16H3v5",
	"rotate-ccw": "M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8M3 3v5h5",
	"sticky-note": "M15.5 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V8.5ZM15 3v6h6",
	x: "M18 6 6 18M6 6l12 12",
};

export function icon(name: string): string {
	return `<svg class="vd-ic" viewBox="0 0 24 24" aria-hidden="true"><path d="${ICONS[name] || ""}"/></svg>`;
}

/** An icon-only button. The label is the accessible name; Obsidian shows it
 *  as the tooltip, so there is no native title next to it. */
export function iconBtn(cls: string, act: string, name: string, label: string, attrs = ""): string {
	return `<button class="${cls}" data-act="${act}"${attrs} aria-label="${esc(label)}">${icon(name)}</button>`;
}

/** Truncates to `n` Unicode CODE POINTS (Array.from() iterates by code point,
 *  matching the generator's own Python `[:n]` semantics -- a plain
 *  `.slice(0,n)` counts UTF-16 units instead and silently diverges on any
 *  supplementary-plane emoji before the cut, the same class of bug fixed in
 *  operator-panel.ts's cleanCaptureTitle for the INBOX matcher). Appends an
 *  ellipsis only when truncation actually happens. For inline free-flowing
 *  text (TODAY's one wrapping line) where a CSS max-width+ellipsis box
 *  doesn't apply -- most other truncation in this codebase is CSS-driven
 *  (week.ts), JS truncation is the exception, not the default. Trims
 *  trailing whitespace/opening-bracket punctuation before the ellipsis --
 *  an exact-N cut landing right after a title's own "(" (confirmed live:
 *  today.q2's title) otherwise reads as an orphaned "(…" immediately
 *  followed by TODAY's own "(WI-148)" id-chip parens. */
export function truncate(s: string | undefined | null, n: number): string {
	if (!s) return "";
	const chars = Array.from(s);
	if (chars.length <= n) return s;
	const cut = chars.slice(0, n).join("").trimEnd().replace(/[([{]+$/, "").trimEnd();
	return `${cut}…`;
}

export function agoTxt(iso: string | null | undefined, now: number = Date.now()): string {
	if (!iso) return "";
	const m = Math.max(0, Math.round((now - new Date(iso).getTime()) / 60000));
	return m < 60 ? `${m}m` : m < 2880 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`;
}

export function ageBadge(a: number | null | undefined): string {
	if (a === null || a === undefined) return `<span class="age rot">90d+</span>`;
	return `<span class="age ${a > 14 ? "rot" : a > 5 ? "old" : ""}">${a}d</span>`;
}

export function dueBadge(w: Any): string {
	const d = w.due_in;
	if (d === null || d === undefined) return "";
	if (d < 0) return `<span class="due over">${-d}d overdue</span>`;
	return `<span class="due ${d <= 3 ? "soon" : ""}">due ${d === 0 ? "today" : `in ${d}d`}</span>`;
}

/** WI-prefix → lane name, derived from the loaded data (registerLanes).
 *  Never a hardcoded roster: lane names are operator content, and the built
 *  main.js is a published release asset — the roster is exactly what the
 *  release leak gate refuses (s984). A prefix from a lane absent in the data
 *  (a closed lane) falls back to the bare prefix. */
let PREFIX_LANE: Record<string, string> = {};

export function registerLanes(data: Any): void {
	const map: Record<string, string> = {};
	for (const L of data?.lanes || []) {
		const name = String(L?.lane || "").replace(" Roadmap", "");
		if (!name) continue;
		for (const key of ["wis", "now", "next", "waiting"]) {
			for (const w of (L && L[key]) || []) {
				const m = /^([A-Z]+)-/.exec(String(w?.id || ""));
				if (m && !map[m[1]]) map[m[1]] = name;
			}
		}
	}
	PREFIX_LANE = map;
}

export function laneOf(w: Any): string {
	if (w.lane) return String(w.lane).replace(" Roadmap", "");
	const m = /^([A-Z]+)-/.exec(String(w.id || ""));
	return m ? (PREFIX_LANE[m[1]] || m[1]) : "";
}

export function contPrompt(id: string): string {
	return `Continue ${id} — read its detail section in the Roadmap, check the latest session state, and pick up the next unchecked task.`;
}

/** Send-to-session (src/seat-send.ts). A thread row carries its prompt as
 *  data-pickup; a WI row passes the prompt here. */
export function sendBtn(prompt?: string): string {
	return iconBtn("thr-btn send", "send", "arrow-right", "Type into a seat (no Enter)", prompt ? ` data-send="${esc(prompt)}"` : "");
}

export function idCell(w: Any): string {
	return `<span class="tid c-${esc(w.status)}" data-act="open" data-id="${esc(w.id)}" data-lane="${esc(laneOf(w))}">${esc(w.id)}</span>`;
}

/** The tab list: every `data.lanes` entry, unfiltered. A lane with no active
 *  session work and no sprint entry still gets its tab (one backlog row "must
 *  read cleanly"). `.focal` still comes from `data.sprints` (the "last typed
 *  in" dot, sorted first). */
export function laneListV5(data: Any): Any[] {
	const sprints: Any[] = data.sprints || [];
	const focal = sprints.find((s) => s.focal)?.lane;
	const blocks: Any[] = (data.lanes || []).slice();
	blocks.sort((a, b) => (a.lane === focal ? -1 : b.lane === focal ? 1 : 0));
	return blocks.map((b) => ({ ...b, focal: b.lane === focal }));
}
