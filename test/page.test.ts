import assert from "node:assert/strict";
import { test } from "node:test";
import { drawPage, layoutPage, MENU_WIDTH, MIN_MENU_HEIGHT, MIN_MENU_WIDTH, type Measure, type Paint, type ScreenItem, type ScreenPage, wrapText } from "../src/page.ts";

/** The columns a character takes, by the usual rule for East Asian wide characters. */
function wide(code: number): boolean {
	return (
		(code >= 0x1100 && code <= 0x115f) ||
		(code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
		(code >= 0xac00 && code <= 0xd7a3) ||
		(code >= 0xf900 && code <= 0xfaff) ||
		(code >= 0xfe30 && code <= 0xfe4f) ||
		(code >= 0xff00 && code <= 0xff60) ||
		(code >= 0xffe0 && code <= 0xffe6) ||
		(code >= 0x1f300 && code <= 0x1f64f) ||
		(code >= 0x1f900 && code <= 0x1f9ff) ||
		code >= 0x20000
	);
}
const chars = (text: string) => [...text].map((char) => ({ char, width: wide(char.codePointAt(0) ?? 0) ? 2 : 1 }));
/** Counts columns without Pi's library, which the tests run without; Pi's own counting is checked in a real terminal. */
const measure: Measure = {
	visibleWidth: (text) => chars(text).reduce((sum, { width }) => sum + width, 0),
	truncate: (text, limit) => {
		let out = "";
		let used = 0;
		for (const { char, width } of chars(text)) {
			if (used + width > limit) break;
			out += char;
			used += width;
		}
		return out;
	},
	slice: (text, start, limit) => {
		let out = "";
		let at = 0;
		for (const { char, width } of chars(text)) {
			if (at >= start && at < start + limit) out += char;
			at += width;
		}
		return out;
	},
};
/** Draws without colours. */
const plain: Paint = (runs) => runs.map((run) => run.text).join("");
/** Draws a page, checks that every line is exactly as wide as the panel, and returns the lines. */
function draw(page: ScreenPage, index: number, width: number, height: number): string[] {
	const laid = layoutPage(page, index, { width, height }, measure);
	assert.ok(laid, `the page should fit in ${width}x${height}`);
	const lines = drawPage(laid.rows, Math.min(width, MENU_WIDTH), measure, plain);
	assert.ok(lines.every((line) => measure.visibleWidth(line) === Math.min(width, MENU_WIDTH)), lines.join("\n"));
	return lines;
}
/** What the paint is asked to draw as the highlighted entry, without the spaces that pad each part. */
function highlighted(page: ScreenPage, index: number, width: number, height: number): string[] {
	const laid = layoutPage(page, index, { width, height }, measure);
	assert.ok(laid);
	const hot: string[] = [];
	drawPage(laid.rows, Math.min(width, MENU_WIDTH), measure, (runs, isHot) => {
		if (isHot) hot.push(runs.map((run) => run.text).join("").trimEnd());
		return "";
	});
	return hot;
}

/** What the paint is asked to draw as the highlighted entry, padding included. */
function highlightedParts(page: ScreenPage, index: number, width: number, height: number): string[] {
	const laid = layoutPage(page, index, { width, height }, measure);
	assert.ok(laid);
	const hot: string[] = [];
	drawPage(laid.rows, Math.min(width, MENU_WIDTH), measure, (runs, isHot) => {
		if (isHot) hot.push(runs.map((run) => run.text).join(""));
		return "";
	});
	return hot;
}

const HELP = "Choose what Pi must ask about before reading: file types such as pdf, a folder such as private/, or a name pattern.";
const CARDS: ScreenPage["cards"] = [
	{ title: "ASK FIRST", ink: "accent", entries: ["csv", "tsv", "xlsx", "xlsm", "xls", "docx", "doc"], empty: "(none)" },
	{ title: "ALWAYS BLOCK", ink: "error", entries: ["parquet", "private/"], empty: "(none)" },
	{ title: "ONLY NOTIFY", ink: "warning", entries: [], empty: "(none)" },
];
const main: ScreenPage = {
	heading: "FileGuard",
	on: true,
	cards: CARDS,
	items: [
		{ icon: "⊕", label: "Protect files…", help: [HELP] },
		{ icon: "⊖", label: "Stop protecting files…", help: ["Drop a rule."] },
		{ icon: "×", label: "Close", help: ["Leave the menu."] },
	],
	esc: "close",
};
const settings: ScreenPage = {
	heading: "How FileGuard behaves",
	on: false,
	items: [
		{ icon: ">", label: "Shell commands", value: "every protected file named", state: "on", help: ["Which commands are checked."] },
		{ icon: "♪", label: "Terminal bell", value: "on", state: "on", help: ["So you notice a prompt."] },
		{ icon: "!", label: "Desktop notification", value: "off", state: "off", help: ["A notification from the system."] },
	],
};

test("a page is as wide as it is laid out for, as tall as its content, and closed by its frame", () => {
	const lines = draw(main, 0, 84, 30);
	// Only as tall as the content: the rest of the terminal stays free.
	assert.equal(lines.length, 14);
	assert.match(lines[0] ?? "", /^╭─ FileGuard ─+ ● ON ─╮$/);
	assert.match(lines.at(-1) ?? "", /^╰─ ↑↓ move   Enter choose   Esc close ─+╯$/);
	assert.ok(lines.slice(1, -1).every((line) => line.startsWith("│ ") && line.endsWith(" │")));
	// Off shows in the frame too.
	assert.match(draw(settings, 0, 84, 30)[0] ?? "", /^╭─ How FileGuard behaves ─+ ○ OFF ─╮$/);
});

test("the menu is never wider than it gets, however large the terminal", () => {
	assert.ok(draw(main, 0, 140, 50).every((line) => measure.visibleWidth(line) === MENU_WIDTH));
});

test("the three lists are boxes side by side; an empty one says so", () => {
	const lines = draw(main, 0, 84, 30);
	const top = lines.find((line) => line.includes("┌─ ASK FIRST "));
	assert.ok(top, lines.join("\n"));
	for (const title of ["ALWAYS BLOCK", "ONLY NOTIFY"]) assert.ok(top.includes(`┌─ ${title} `), title);
	assert.ok(lines.some((line) => line.includes("│ csv  tsv  xlsx  xlsm    │ │ parquet  private/     │ │ (none) ")), lines.join("\n"));
	assert.equal(lines.filter((line) => line.includes("┌─ ")).length, 2, "the three boxes share one line, and the help has a box of its own");
});

test("the highlighted entry carries the pointer, and what it does is said beside the list", () => {
	const first = draw(main, 0, 84, 30);
	const second = draw(main, 1, 84, 30);
	assert.ok(first.some((line) => line.includes("→ ⊕ Protect files…")), first.join("\n"));
	assert.ok(second.some((line) => line.includes("→ ⊖ Stop protecting files…")), second.join("\n"));
	assert.ok(!second.some((line) => line.includes("→ ⊕")));
	// The help is a box titled with the highlighted entry, as tall as the list.
	assert.ok(first.some((line) => line.includes("┌─ Protect files… ")));
	assert.ok(second.some((line) => line.includes("┌─ Stop protecting files… ")));
	assert.ok(first.some((line) => line.includes("│ Choose what Pi must ask about before reading: ")));
	assert.ok(first.some((line) => line.includes("│ private/, or a name pattern.")));
	// The help is a box as tall as the list: it starts on the row of the first entry, and with a
	// long help the list gets empty rows under it.
	const top = first.findIndex((line) => line.includes("┌─ Protect files… "));
	const bottom = first.findIndex((line, at) => at > top && /└─+┘ │$/.test(line));
	assert.ok(top > 0 && bottom > top, first.join("\n"));
	assert.ok((first[top] ?? "").includes("→ ⊕ Protect files…"));
	assert.ok(bottom >= first.findIndex((line) => line.includes("× Close")));
	// With a short help, the box ends on the row of the last entry.
	const short = draw(main, 1, 84, 30);
	const shortTop = short.findIndex((line) => line.includes("┌─ Stop protecting files… "));
	const shortBottom = short.findIndex((line, at) => at > shortTop && /└─+┘ │$/.test(line));
	assert.ok((short[shortBottom] ?? "").includes("× Close"), short.join("\n"));
});

test("only the parts of the highlighted entry are marked, and the paint is asked for them", () => {
	assert.deepEqual(highlighted(main, 1, 84, 30), ["→ ⊖ Stop protecting files…"]);
	// With a column of values, the value is part of the entry.
	assert.deepEqual(highlighted(settings, 0, 84, 30), ["→ > Shell commands", "  every protected file named"]);
});

test("the spaces that pad a highlighted part are highlighted with it, so that the entry is one band", () => {
	// A name shorter than the column is padded to the column, and the value follows at once.
	const parts = highlightedParts(settings, 0, 84, 30);
	assert.equal(parts.length, 2);
	assert.match(parts[0] ?? "", /^→ > Shell commands +$/);
	assert.match(parts[1] ?? "", /^  every protected file named$/);
	// The band reaches as far as the column of values for an entry that has no value of its own.
	const unvalued = highlightedParts({ ...settings, items: settings.items?.map((item, at) => (at === 0 ? { ...item, value: undefined } : item)) }, 0, 84, 30);
	assert.equal(unvalued.length, 2);
	assert.match(unvalued[0] ?? "", /^→ > Shell commands +$/);
	assert.match(unvalued[1] ?? "", /^ +$/);
});

test("the note of the last change is shown under the heading", () => {
	const lines = draw({ ...main, note: { text: "FileGuard now always blocks: pdf", kind: "success" } }, 0, 84, 30);
	assert.match(lines[2] ?? "", /^│  ✓ FileGuard now always blocks: pdf +│$/);
	// A long note continues on a second line, and no further.
	const long = draw({ ...main, note: { text: "word ".repeat(40).trim(), kind: "error" } }, 0, 84, 30);
	assert.match(long[2] ?? "", /^│  ✕ word word word /);
	assert.match(long[3] ?? "", /^│    word word word /);
	assert.match(long[4] ?? "", /^│ +│$/);
});

test("values stand in a column of their own, and the help goes under the list when it has no room", () => {
	const lines = draw(settings, 0, 84, 30);
	assert.equal(lines[2], "│ → > Shell commands        every protected file named".padEnd(83) + "│");
	assert.equal(lines[4], "│   ! Desktop notification  off".padEnd(83) + "│");
	assert.ok(lines.some((line) => line.includes("│ Which commands are checked.")));
});

test("a label longer than its column is cut with an ellipsis; one that fits is not", () => {
	const page: ScreenPage = { heading: "FileGuard", on: true, items: [{ icon: "×", label: "x".repeat(60), help: ["h"] }, { icon: "×", label: "Close" }] };
	const lines = draw(page, 0, 60, 20);
	assert.ok(lines.some((line) => line.includes(`${"x".repeat(51)}…`)), lines.join("\n"));
	assert.ok(lines.some((line) => line.includes("× Close ") && !line.includes("Close…")));
});

test("on a narrow terminal the help goes under the list and the lists take lines of their own", () => {
	const lines = draw(main, 0, 48, 20);
	assert.ok(!lines.some((line) => line.includes("┌─")), lines.join("\n"));
	// A list that does not fit on one line carries on under its entries, cut with an ellipsis only
	// when an entry itself is too long.
	assert.ok(lines.some((line) => line.includes("ASK FIRST  csv  tsv  xlsx  xlsm  xls  docx")));
	assert.ok(lines.some((line) => line.includes("│             doc ")));
	assert.ok(lines.some((line) => line.includes("ALWAYS BLOCK  parquet  private/")));
	assert.ok(lines.some((line) => line.includes("ONLY NOTIFY  (none)")));
	// The help is three lines at most; the rest is marked as cut, not dropped.
	assert.ok(lines.some((line) => line.includes("│ Choose what Pi must ask about before")));
	assert.ok(lines.some((line) => /or a name patt… +│$/.test(line)), lines.join("\n"));
});

test("on a short terminal every entry stays on screen before the help under the list and the lists", () => {
	// Labels long enough that the help has no room beside the list.
	const items: ScreenItem[] = Array.from({ length: 8 }, (_, at) => ({ icon: "·", label: `Entry number ${at + 1} with a longer name`, help: ["What it does."] }));
	const page: ScreenPage = { heading: "FileGuard", on: true, cards: CARDS, items };
	const count = (lines: string[]) => lines.filter((line) => line.includes("· Entry number ")).length;
	// Room for everything.
	assert.equal(count(draw(page, 0, 84, 30)), 8);
	assert.ok(draw(page, 0, 84, 30).some((line) => line.includes("What it does.")));
	// Short: the help under the list goes first, then the lists; the eight entries stay.
	const medium = draw(page, 0, 60, 22);
	assert.ok(medium.some((line) => line.includes("│ What it does.")) && medium.some((line) => line.includes("ASK FIRST")));
	const short = draw(page, 0, 60, 14);
	assert.equal(count(short), 8);
	assert.ok(!short.some((line) => line.includes("What it does") || line.includes("ASK FIRST")));
});

test("a list longer than the room scrolls with the pointer and says how many entries are hidden", () => {
	const items: ScreenItem[] = Array.from({ length: 20 }, (_, at) => ({ icon: "·", label: `Entry ${at + 1}` }));
	const page: ScreenPage = { heading: "FileGuard", on: true, items };
	const shown = (index: number) => draw(page, index, 48, 16).filter((line) => line.includes("· Entry "));
	// Twelve rows are free, two of which say how many entries are hidden: ten are shown.
	assert.equal(shown(10).length, 10);
	const middle = draw(page, 10, 48, 16);
	const hidden = (lines: string[]) => lines.filter((line) => /^[│] +[↑↓] \d+ more/.test(line));
	assert.deepEqual(hidden(middle), [middle.find((line) => /↑ 5 more/.test(line)), middle.find((line) => /↓ 5 more/.test(line))]);
	assert.ok(middle.some((line) => line.includes("→ · Entry 11")));
	assert.deepEqual(hidden(draw(page, 0, 48, 16)).map((line) => /↓ \d+ more/.exec(line)?.[0]), ["↓ 10 more"]);
	assert.ok(draw(page, 19, 48, 16).some((line) => line.includes("→ · Entry 20")));
	assert.deepEqual(hidden(draw(page, 19, 48, 16)).map((line) => /↑ \d+ more/.exec(line)?.[0]), ["↑ 10 more"]);
});

test("a terminal too small for the menu is said so, instead of getting a cut-up page", () => {
	assert.equal(layoutPage(main, 0, { width: MIN_MENU_WIDTH - 1, height: 30 }, measure), undefined);
	assert.equal(layoutPage(main, 0, { width: 84, height: MIN_MENU_HEIGHT - 1 }, measure), undefined);
	assert.ok(layoutPage(main, 0, { width: MIN_MENU_WIDTH, height: MIN_MENU_HEIGHT }, measure));
	assert.equal(layoutPage({ ...main, items: [] }, 0, { width: 84, height: 30 }, measure), undefined);
});

test("the pointer starts on the entry asked for, even when that is out of range", () => {
	assert.deepEqual(highlighted(main, 1, 84, 30), ["→ ⊖ Stop protecting files…"]);
	assert.deepEqual(highlighted(main, 99, 84, 30), ["→ × Close"]);
});

test("text is wrapped at spaces to the width, and a word too long is cut without losing its end", () => {
	assert.deepEqual(wrapText("aaa bbb ccc ddd", 7, measure), ["aaa bbb", "ccc ddd"]);
	assert.deepEqual(wrapText("abcdefghij k", 5, measure), ["abcd…", "efgh…", "ij k"]);
	assert.deepEqual(wrapText("", 5, measure), [""]);
	// A word of wide characters is cut between characters: three of them and the ellipsis is eight columns.
	assert.deepEqual(wrapText("汉字汉字汉字 汉字", 8, measure), ["汉字汉…", "字汉字", "汉字"]);
});
