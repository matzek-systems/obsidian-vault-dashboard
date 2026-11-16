/** How the switcher's list is grouped. The operator changes it from the list itself. */
export type GroupMode = "project" | "kind" | "window";

export const GROUP_MODES: { mode: GroupMode; label: string }[] = [
	{ mode: "project", label: "Project" },
	{ mode: "kind", label: "Kind" },
	{ mode: "window", label: "Window" },
];

export type RowKind = "seat" | "note" | "arrival" | "action";

export interface Row {
	kind: RowKind;
	title: string;
	/** Second, quieter text: a seat's focus, a note's folder, an arrival's sender. */
	sub: string;
	/** Project the row belongs to; "" when it has none. */
	lane: string;
	/** Label of the window that holds it; "" for rows that live in no window. */
	window: string;
	/** Showing in the window the switcher was opened from. */
	here: boolean;
	mark: "busy" | "done" | "idle" | "";
	/** Fixed group, whatever the mode. */
	group?: string;
	/** The list stays open after the row runs. */
	keepOpen?: boolean;
	run(): void;
}

export interface Group { name: string; rows: Row[] }

const KIND_GROUP: Record<RowKind, string> = { seat: "Seats", note: "Notes", arrival: "Arrived", action: "Actions" };

export function groupName(row: Row, mode: GroupMode): string {
	if (row.group) return row.group;
	if (mode === "kind" || row.kind === "arrival" || row.kind === "action") return KIND_GROUP[row.kind];
	if (mode === "window") return row.window || "No window";
	return row.lane || "Other";
}

/** Groups in the order their first row appears; rows keep their order inside a group. */
export function groupRows(rows: Row[], mode: GroupMode): Group[] {
	const groups = new Map<string, Row[]>();
	for (const row of rows) {
		const name = groupName(row, mode);
		const had = groups.get(name);
		if (had) had.push(row); else groups.set(name, [row]);
	}
	return [...groups].map(([name, list]) => ({ name, rows: list }));
}

/** Every word of the query appears somewhere in the row's text. An empty query matches all. */
export function matches(row: Row, query: string): boolean {
	const hay = `${row.title} ${row.sub} ${row.lane} ${row.window} ${row.kind}`.toLowerCase();
	return query.toLowerCase().split(/\s+/).every(word => hay.includes(word));
}

/** The project a vault path belongs to: its area or project folder, its roadmap's lane,
 *  "_System" for system files, "" for anything else. */
export function laneOfPath(path: string): string {
	const area = /^(?:03_Areas|02_Projects)\/([^/]+)\//.exec(path);
	if (area) return area[1];
	const roadmap = /\/Roadmaps\/(.+?) Roadmap\.md$/.exec(path);
	if (roadmap) return roadmap[1];
	return path.startsWith("00_System/") ? "_System" : "";
}
