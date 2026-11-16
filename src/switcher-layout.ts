export interface Rect { x: number; y: number; width: number; height: number }

/** "focus": the first window takes the left two thirds, the rest stack in the right third.
 *  "even": every window gets an equal column. */
export type LayoutMode = "focus" | "even";

/** Rectangles for `n` windows inside `area`, first window first. The last column or row takes
 *  the pixels the division leaves over, so the area is filled exactly. */
export function layoutRects(area: Rect, n: number, mode: LayoutMode): Rect[] {
	if (n <= 0) return [];
	if (n === 1) return [{ ...area }];
	if (mode === "even") {
		const w = Math.floor(area.width / n);
		return Array.from({ length: n }, (_, i) => ({
			x: area.x + i * w, y: area.y, width: i === n - 1 ? area.width - i * w : w, height: area.height,
		}));
	}
	const main = Math.round(area.width * 2 / 3);
	const h = Math.floor(area.height / (n - 1));
	return [
		{ x: area.x, y: area.y, width: main, height: area.height },
		...Array.from({ length: n - 1 }, (_, i) => ({
			x: area.x + main, y: area.y + i * h, width: area.width - main, height: i === n - 2 ? area.height - i * h : h,
		})),
	];
}
