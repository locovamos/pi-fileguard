/**
 * The big `/fileguard` menu as Pi shows it in a terminal: a component that draws a page
 * (see page.ts) with the theme's colours, and moves with the keys Pi's own lists use.
 *
 * It exists only in a terminal. Pi gives an extension nothing to draw on when a client drives it
 * or when it runs without a window, so `/fileguard` keeps its dialogs for those cases.
 */

import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { getSelectPageIndex, sliceByColumn, truncateToWidth, visibleWidth, type Component, type KeybindingsManager, type TUI } from "@earendil-works/pi-tui";
import { MENU_WIDTH, MIN_MENU_HEIGHT, MIN_MENU_WIDTH, drawPage, layoutPage, type Ink, type Run, type ScreenPage, type ScreenResult } from "./page.ts";

/** The theme colour of each role in a page. Text has none: it keeps the terminal's own. */
const COLOUR: Record<Ink, ThemeColor | undefined> = {
	title: "accent",
	text: undefined,
	label: "muted",
	dim: "dim",
	accent: "accent",
	success: "success",
	warning: "warning",
	error: "error",
	border: "borderMuted",
};

/** Pi ends a cut with a reset of the colours, which is not wanted in the middle of a line. */
const RESET_END = new RegExp(`${String.fromCharCode(27)}\\[0m$`);
/** What the theme answers for a background it leaves to the terminal. */
const DEFAULT_BACKGROUND = `${String.fromCharCode(27)}[49m`;
const measure = {
	visibleWidth,
	truncate: (text: string, width: number) => truncateToWidth(text, width, "").replace(RESET_END, ""),
	slice: (text: string, start: number, width: number) => sliceByColumn(text, start, width),
};

/** What the component draws with: the terminal, the theme and the keys. */
export interface ScreenKit {
	tui: TUI;
	theme: Theme;
	keybindings: KeybindingsManager;
}

/** The component of one page. `done` ends it: with the entry chosen, or with nothing when left. */
export function screenComponent(page: ScreenPage, start: number, { tui, theme, keybindings }: ScreenKit, done: (result: ScreenResult) => void): Component {
	const count = page.items.length;
	let index = Math.max(0, Math.min(start, count - 1));
	let shown = count;
	let cache: { size: string; lines: string[] } | undefined;
	/** The parts with their colours; the highlighted entry gets the theme's selection colour. */
	const paint = (runs: Run[], hot: boolean) => {
		const text = runs
			.map((item) => {
				const colour = COLOUR[item.ink];
				const coloured = colour === undefined ? item.text : theme.fg(colour, item.text);
				return item.bold ? theme.bold(coloured) : coloured;
			})
			.join("");
		if (!hot) return text;
		// Pi's system theme has no selection colour when the terminal told Pi nothing about its
		// colours. The entry is then shown in inverse video, so that it still stands out.
		return theme.getBgAnsi("selectedBg") === DEFAULT_BACKGROUND ? theme.inverse(text) : theme.style(text, { bg: "selectedBg" });
	};
	return {
		render(width) {
			// A row free above and below when the terminal has them, so that the panel does not touch its edges.
			const height = Math.max(MIN_MENU_HEIGHT, tui.terminal.rows - 2);
			const size = `${width}x${height}`;
			if (cache?.size === size) return cache.lines;
			const panel = Math.min(width, MENU_WIDTH);
			const laid = layoutPage(page, index, { width: panel, height }, measure);
			shown = laid?.visible ?? count;
			// The panel sits in the middle of the row; what is beside it is drawn blank.
			const left = Math.floor((width - panel) / 2);
			const before = " ".repeat(left);
			const after = " ".repeat(width - panel - left);
			cache = { size, lines: laid ? drawPage(laid.rows, panel, measure, paint).map((line) => before + line + after) : [] };
			return cache.lines;
		},
		handleInput(data) {
			if (keybindings.matches(data, "tui.select.up")) index = (index - 1 + count) % count;
			else if (keybindings.matches(data, "tui.select.down")) index = (index + 1) % count;
			else if (keybindings.matches(data, "tui.select.confirm")) return done({ kind: "pick", index });
			else if (keybindings.matches(data, "tui.select.cancel")) return done({ kind: "leave" });
			else {
				const paged = getSelectPageIndex(keybindings, data, index, count, Math.max(1, shown));
				if (paged === undefined) return;
				index = paged;
			}
			cache = undefined;
			tui.requestRender();
		},
		invalidate() {
			cache = undefined;
		},
	};
}

/**
 * For Pi's `ctx.ui.custom`: the page as a component. A terminal too small for the menu ends the
 * page at once with `too-small`, and the caller uses the dialogs instead. `onTerminal` hears the
 * size of the terminal before anything is drawn.
 */
export function screenFactory(page: ScreenPage, start: number, onTerminal: (terminal: { columns: number; rows: number }) => void = () => undefined) {
	return (tui: TUI, theme: Theme, keybindings: KeybindingsManager, done: (result: ScreenResult) => void): Component => {
		onTerminal(tui.terminal);
		if (tui.terminal.columns < MIN_MENU_WIDTH || tui.terminal.rows < MIN_MENU_HEIGHT) {
			done({ kind: "too-small" });
			return { render: () => [], invalidate() {} };
		}
		return screenComponent(page, start, { tui, theme, keybindings }, done);
	};
}

/**
 * How Pi shows the page: a panel in the middle of the terminal. The overlay is as wide as the
 * terminal and draws the panel in the middle of its rows, because Pi would otherwise show the
 * conversation beside a narrower overlay, two letters of each line at each edge.
 */
export function menuOverlay(terminal: () => { columns: number; rows: number }) {
	return {
		overlay: true as const,
		// Read again on every draw, so that the panel follows a terminal that is resized.
		overlayOptions: () => ({ anchor: "center" as const, width: Math.max(1, terminal().columns), maxHeight: "100%" as const }),
		// Tells the terminal that Pi waits for the user.
		blocked: { kind: "question" as const, message: "FileGuard menu" },
	};
}
