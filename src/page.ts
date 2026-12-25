/**
 * The pages of the big `/fileguard` menu, laid out as rows of coloured parts.
 *
 * Nothing is drawn here. `layoutPage` turns a page, its highlighted entry and the room there is
 * into rows: a frame with the heading, boxes for the lists, the entries with their icons, and what
 * the highlighted entry does. The component Pi shows (screen.ts) gives the parts their colours.
 * Keeping the layout apart from the drawing makes it testable without a terminal.
 */

/** A role in the page. The theme gives each its colour when the page is drawn. */
export type Ink = "title" | "text" | "label" | "dim" | "accent" | "success" | "warning" | "error" | "border";

/** Text in one role. */
export interface Run {
	text: string;
	ink: Ink;
	bold?: boolean;
}

/** A stretch of a row, padded or cut to `width` columns. */
export interface Part {
	runs: Run[];
	width: number;
	/** The part belongs to the highlighted entry, which gets the selection colour. */
	hot?: boolean;
}

export interface Row {
	parts: Part[];
}

/** How good a shown value is, for its colour. */
export type State = "on" | "off" | "warn" | "bad";
export type NoteKind = "info" | "success" | "warning" | "error";

/** One entry of the list. */
export interface ScreenItem {
	/** A symbol before the label, one column wide. */
	icon: string;
	label: string;
	/** The current value, in a column of its own. */
	value?: string;
	/** Marks the choice that is the current one; its label then says "(now)". */
	now?: boolean;
	state?: State;
	/** What the entry does, shown while it is highlighted. */
	help?: string[];
}

/** One list of protected files. */
export interface ScreenCard {
	title: string;
	ink: Ink;
	entries: string[];
	empty: string;
}

export interface ScreenPage {
	heading: string;
	/** For the indicator in the frame. */
	on: boolean;
	/** The result of the last change. */
	note?: { text: string; kind: NoteKind };
	/** A line above the list. */
	question?: string;
	cards?: ScreenCard[];
	items: ScreenItem[];
	/** The entry the pointer starts on. */
	index?: number;
	/** What the keys line at the bottom says about Escape. */
	esc?: string;
}

export type ScreenResult = { kind: "pick"; index: number } | { kind: "leave" } | { kind: "too-small" };

/** How text is measured on the terminal. */
export interface Measure {
	/** The columns a string takes, ignoring colour codes. */
	visibleWidth(text: string): number;
	/** The string cut to at most `width` columns, without an ellipsis. */
	truncate(text: string, width: number): string;
	/** Part of the string, from a column, for the given width. */
	slice(text: string, start: number, width: number): string;
}

/** The widest the menu gets, however large the terminal. */
export const MENU_WIDTH = 100;
/** Below this the menu is not drawn, and Pi's dialogs are used instead. */
export const MIN_MENU_WIDTH = 48;
export const MIN_MENU_HEIGHT = 14;

const NOTE_ICON: Record<NoteKind, string> = { info: "i", success: "✓", warning: "!", error: "✕" };
const NOTE_INK: Record<NoteKind, Ink> = { info: "accent", success: "success", warning: "warning", error: "error" };
const STATE_INK: Record<State, Ink> = { on: "success", off: "dim", warn: "warning", bad: "error" };

const run = (text: string, ink: Ink, bold = false): Run => (bold ? { text, ink, bold: true } : { text, ink });
const space = (width: number): Part => ({ runs: [run(" ", "text")], width });
const part = (runs: Run[], width: number, hot = false): Part => (hot ? { runs, width, hot: true } : { runs, width });

/** Plain text over lines of at most `width` columns, broken at spaces; a word too long is cut. */
export function wrapText(text: string, width: number, measure: Measure): string[] {
	const lines: string[] = [];
	let line = "";
	for (const word of text.split(/\s+/).filter(Boolean)) {
		if (line === "") line = word;
		else if (measure.visibleWidth(line) + 1 + measure.visibleWidth(word) <= width) line = `${line} ${word}`;
		else {
			lines.push(line);
			line = word;
		}
		while (measure.visibleWidth(line) > width) {
			// Cut before the last column, where the ellipsis goes, and never inside a wide character.
			let keep = Math.max(1, width - 1);
			while (keep > 1 && measure.visibleWidth(measure.slice(line, 0, keep)) !== keep) keep--;
			lines.push(`${measure.slice(line, 0, keep)}…`);
			// The rest of the word is wrapped like any other text.
			line = measure.slice(line, keep, measure.visibleWidth(line)).trimStart();
		}
	}
	if (line !== "") lines.push(line);
	return lines.length > 0 ? lines : [""];
}

/** The entries of one list as lines of chips, `csv  tsv  xlsx`, wrapped to the width. */
function chipLines(entries: string[], width: number, measure: Measure): string[] {
	const lines: string[] = [];
	let line = "";
	for (const entry of entries) {
		const joined = line === "" ? entry : `${line}  ${entry}`;
		if (line !== "" && measure.visibleWidth(joined) > width) {
			lines.push(line);
			line = entry;
		} else line = joined;
	}
	if (line !== "" || lines.length === 0) lines.push(line);
	// A single entry wider than the box is cut, and says so.
	return lines.map((text) => (measure.visibleWidth(text) > width ? `${measure.truncate(text, Math.max(0, width - 1))}…` : text));
}

/** The three lists as lines of their own, `ASK FIRST  csv  tsv`, when the menu is too narrow for the boxes. */
function plainCardRows(cards: ScreenCard[], span: number, measure: Measure): { rows: Row[]; lines: number } {
	const rows: Row[] = [];
	for (const card of cards) {
		const lead = `${card.title}  `;
		const indent = measure.visibleWidth(lead);
		const text = card.entries.length === 0 ? wrapText(card.empty, span - indent, measure) : chipLines(card.entries, span - indent, measure);
		text.forEach((shown, at) =>
			rows.push({ parts: [space(1), part([run(at === 0 ? lead : " ".repeat(indent), card.ink, true), run(shown, card.entries.length === 0 ? "dim" : "text")], span)] }),
		);
	}
	return { rows, lines: rows.length };
}

/** The lines of text that fit: at most `most` of them, the last one ending in an ellipsis when more were cut. */
function fit(lines: string[], most: number, columns: number, measure: Measure): string[] {
	if (lines.length <= most) return lines;
	const rest = lines.slice(most - 1).join(" ");
	return [...lines.slice(0, most - 1), measure.visibleWidth(rest) > columns ? `${measure.truncate(rest, Math.max(0, columns - 1))}…` : rest];
}

/** A text line inside a box, `│ text │`, padded to the box's width. */
function boxed(text: string, ink: Ink, width: number, measure: Measure): Part {
	const pad = " ".repeat(Math.max(0, width - 3 - measure.visibleWidth(text)));
	return part([run("│ ", "border"), run(text, ink), run(pad, "text"), run("│", "border")], width);
}

/** A box's top line with its title, `┌─ Title ───┐`; without a title, its bottom line. */
function edged(title: string | undefined, ink: Ink, width: number, measure: Measure): Part {
	if (title === undefined) return part([run(`└${"─".repeat(width - 2)}┘`, "border")], width);
	const shown = measure.visibleWidth(title) > width - 5 ? measure.truncate(title, width - 6) : title;
	const fill = "─".repeat(Math.max(1, width - 5 - measure.visibleWidth(shown)));
	return part([run("┌─", "border"), run(` ${shown} `, ink, true), run(fill, "border"), run("┐", "border")], width);
}

/** The three lists as boxes side by side, as rows of parts that together span `span`. */
function cardRows(cards: ScreenCard[], span: number, measure: Measure): { rows: Row[]; lines: number } {
	const box = Math.floor((span - 2) / 3);
	const widths = [span - 2 - 2 * box, box, box];
	const text = cards.map((card, at) => (card.entries.length === 0 ? [card.empty] : chipLines(card.entries, widths[at] - 4, measure)));
	const lines = Math.max(...text.map((entries) => entries.length));
	const rows: Row[] = [];
	for (let at = 0; at < lines + 2; at++) {
		const cells = cards.map((card, index) =>
			at === 0
				? edged(card.title, card.ink, widths[index], measure)
				: at === lines + 1
					? edged(undefined, card.ink, widths[index], measure)
					: boxed(text[index][at - 1] ?? "", card.entries.length === 0 ? "dim" : "text", widths[index], measure),
		);
		rows.push({ parts: [cells[0], space(1), cells[1], space(1), cells[2]] });
	}
	return { rows, lines };
}

/**
 * Lays a page out for the room given, or returns undefined when that is too small for it. The
 * menu is never wider than {@link MENU_WIDTH} and only as tall as its content.
 */
export function layoutPage(
	page: ScreenPage,
	index: number,
	size: { width: number; height: number },
	measure: Measure,
): { rows: Row[]; visible: number } | undefined {
	if (size.width < MIN_MENU_WIDTH || size.height < MIN_MENU_HEIGHT || page.items.length === 0) return undefined;
	const width = Math.min(size.width, MENU_WIDTH);
	const inner = width - 4;
	const room = size.height - 2;
	const items = page.items;
	const current = Math.max(0, Math.min(index, items.length - 1));
	const widest = (texts: string[]) => Math.max(0, ...texts.map((text) => measure.visibleWidth(text)));
	/** Text cut to `columns`, with an ellipsis when something was cut. */
	const cut = (text: string, columns: number) => (measure.visibleWidth(text) <= columns ? text : `${measure.truncate(text, Math.max(0, columns - 1))}…`);

	// The columns of the list: the pointer, the icon, the label, and the values in a column of their own.
	// When the room is short, the values are left out altogether rather than cut to a few letters.
	const labelOf = (item: ScreenItem) => (item.now ? `${item.label} (now)` : item.label);
	let labelWidth = widest(items.map(labelOf));
	const valueWidth = widest(items.map((item) => item.value ?? ""));
	const valueRoom = inner - 6 - labelWidth;
	const hasValues = valueWidth > 0 && valueRoom >= 8;
	const shownValueWidth = hasValues ? Math.min(valueWidth, valueRoom) : 0;
	if (!hasValues && 4 + labelWidth > inner) labelWidth = Math.max(8, inner - 4);
	const listWidth = 4 + labelWidth + (hasValues ? 2 + shownValueWidth : 0);
	const anyHelp = items.some((item) => (item.help?.length ?? 0) > 0);
	// What the highlighted entry does goes beside the list when the menu is wide enough, else under it.
	const beside = anyHelp && inner - listWidth - 1 >= 28;
	const helpWidth = beside ? inner - listWidth - 1 : 0;
	const help = (item: ScreenItem) => {
		const lines = item.help ?? [];
		// Without a column for values, each value is said in the help.
		const now = !hasValues && item.value !== undefined ? [`Now: ${item.value}.`] : [];
		return lines.length + now.length === 0 ? [] : wrapText([...now, ...lines].join(" "), (beside ? helpWidth : inner) - 4, measure);
	};

	const note = page.note;
	const noteLines = note ? fit(wrapText(note.text, inner - 5, measure), 2, inner - 5, measure) : [];
	// The question stands above the list, on two lines at most.
	const questionLines = page.question ? fit(wrapText(page.question, inner - 1, measure), 2, inner - 1, measure) : [];
	// The lists are boxes when the menu is wide enough; else each takes lines of its own.
	const boxedCards = page.cards && page.cards.length === 3 && inner >= 60 ? cardRows(page.cards, inner - 1, measure) : undefined;
	const plainCards = page.cards && !boxedCards ? plainCardRows(page.cards, inner - 1, measure) : undefined;
	const cardRowsNeeded = boxedCards ? boxedCards.lines + 4 : plainCards ? plainCards.lines + 1 : 0;
	let showCards = page.cards !== undefined;
	let showHelp = anyHelp && !beside;
	const needed = () => 2 + noteLines.length + (questionLines.length > 0 ? questionLines.length + 1 : 0) + (showCards ? cardRowsNeeded : 0) + (showHelp ? 4 : 0);
	// Every entry on screen comes first; then the help under the list, then the lists. Only a list
	// that fits nowhere scrolls.
	let left = 0;
	for (;;) {
		left = room - needed();
		if (left >= items.length) break;
		if (showHelp) showHelp = false;
		else if (showCards) showCards = false;
		else break;
	}
	if (left < Math.min(items.length, 3)) return undefined;
	const scroll = items.length > left;
	const visible = scroll ? Math.max(1, left - 2) : items.length;
	const first = Math.max(0, Math.min(current - Math.floor(visible / 2), items.length - visible));

	const body: Row[] = [];
	const row = (...parts: Part[]) => body.push({ parts });
	const inset = (runs: Run[]) => row(space(1), part(runs, inner - 1));

	row();
	if (note) {
		const ink = NOTE_INK[note.kind];
		noteLines.forEach((text, at) => inset([run(at === 0 ? NOTE_ICON[note.kind] : " ", ink, true), run(` ${text}`, ink)]));
		row();
	}
	if (showCards && boxedCards) {
		for (const lines of boxedCards.rows) row(space(1), ...lines.parts);
		row();
	} else if (showCards && plainCards) {
		for (const lines of plainCards.rows) row(...lines.parts);
		row();
	}
	if (questionLines.length > 0) {
		for (const text of questionLines) inset([run(text, "title", true)]);
		row();
	}

	const list: Row[] = [];
	if (scroll && first > 0) list.push({ parts: [part([run(`  ↑ ${first} more`, "dim")], listWidth)] });
	for (let at = first; at < first + visible; at++) {
		const item = items[at];
		const hot = at === current;
		const parts = [part([run(hot ? "→ " : "  ", "accent"), run(`${item.icon} `, "accent"), run(cut(labelOf(item), labelWidth), "text", hot)], 4 + labelWidth, hot)];
		if (hasValues) {
			const state = item.value === undefined ? undefined : (item.state ?? "off");
			parts.push(part([run("  ", "text"), run(cut(item.value ?? "", shownValueWidth), state === undefined ? "text" : STATE_INK[state], state !== undefined && state !== "off")], 2 + shownValueWidth, hot));
		}
		list.push({ parts });
	}
	if (scroll && first + visible < items.length) list.push({ parts: [part([run(`  ↓ ${items.length - first - visible} more`, "dim")], listWidth)] });

	const pane = help(items[current]);
	if (beside) {
		// The help as a box as tall as the list, titled with the entry it is about.
		const blank = boxed("", "label", helpWidth, measure);
		const frame: Part[] =
			pane.length === 0
				? []
				: [edged(cut(items[current].label, helpWidth - 4), "title", helpWidth, measure), ...pane.map((text) => boxed(text, "label", helpWidth, measure)), ...Array(Math.max(0, list.length - pane.length - 2)).fill(blank), edged(undefined, "title", helpWidth, measure)];
		const height = Math.max(list.length, frame.length);
		for (let at = 0; at < height; at++) row(...(list[at]?.parts ?? [part([], listWidth)]), space(1), frame[at] ?? part([], helpWidth));
	} else {
		body.push(...list);
		if (showHelp && pane.length > 0) {
			row();
			// Three lines at most; what does not fit is ended with an ellipsis, not dropped.
			for (const text of fit(pane, 3, inner - 4, measure)) row(space(1), part([run("│ ", "accent"), run(text, "label")], inner - 1));
		}
	}
	row();

	// The frame: the heading and whether the guard is on in the top line, the keys in the bottom one.
	const status = page.on ? " ● ON " : " ○ OFF ";
	const edge = (lead: string, text: string, ink: Ink, after: string, tail: string): Row => {
		const textWidth = measure.visibleWidth(text);
		const fill = width - 4 - textWidth - after.length;
		const parts = [part([run(lead, "border")], 2), part([run(text, ink, true)], textWidth), part([run("─".repeat(fill), "border")], fill)];
		if (after.length > 0) parts.push(part([run(after, page.on ? "success" : "dim", true)], after.length));
		parts.push(part([run(tail, "border")], 2));
		return { parts };
	};
	const rows: Row[] = [edge("╭─", cut(` ${page.heading} `, width - 5 - status.length), "title", status, "─╮")];
	for (const lines of body) {
		const content = lines.parts.reduce((sum, item) => sum + item.width, 0);
		rows.push({ parts: [part([run("│", "border")], 1), space(1), ...lines.parts, space(Math.max(0, inner - content)), space(1), part([run("│", "border")], 1)] });
	}
	rows.push(edge("╰─", cut(` ↑↓ move   Enter choose   Esc ${page.esc ?? "back"} `, width - 4), "dim", "", "─╯"));
	return { rows, visible };
}

/** Gives the parts of a row their colours; a part of the highlighted entry is marked. */
export type Paint = (runs: Run[], hot: boolean) => string;

function fitted(text: string, width: number, measure: Measure): string {
	const shown = measure.visibleWidth(text);
	return shown > width ? measure.truncate(text, width) : text + " ".repeat(width - shown);
}

/** A part with its colours, spaces that pad it included: the padding of a highlighted part is highlighted with it. */
function painted(item: Part, measure: Measure, paint: Paint): string {
	const pad = Math.max(0, item.width - measure.visibleWidth(item.runs.map((run) => run.text).join("")));
	return fitted(paint(pad > 0 ? [...item.runs, run(" ".repeat(pad), "text")] : item.runs, item.hot === true), item.width, measure);
}

/** Draws the rows; every line comes out exactly `width` columns wide. */
export function drawPage(rows: Row[], width: number, measure: Measure, paint: Paint): string[] {
	return rows.map((lines) => {
		// Each part is padded on its own, so that what follows starts at its column.
		return fitted(lines.parts.map((item) => painted(item, measure, paint)).join(""), width, measure);
	});
}
