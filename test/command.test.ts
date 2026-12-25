import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { argumentCompletions, forgetLabel, menuOptions, menuTitle, runFileGuardCommand, type CommandHost, statusLines } from "../src/command.ts";
import { CONFIG_FILENAME, ConfigStore } from "../src/config.ts";
import { FileGuard, type GuardHost } from "../src/guard.ts";
import { MIN_MENU_HEIGHT, MIN_MENU_WIDTH, type ScreenPage, type ScreenResult } from "../src/page.ts";
import { makeProject, readProject } from "./helpers.ts";

const USER_FILE = join("agent", CONFIG_FILENAME);
const PROJECT_FILE = join(".pi", CONFIG_FILENAME);

const FORGET = forgetLabel(1);
/** The panel's answer: the entry at `index` was chosen; `leave` is Escape. */
const pick = (index: number): ScreenResult => ({ kind: "pick", index });
const leave: ScreenResult = { kind: "leave" };

/** A host for calls that must not need the user. */
function quietHost(): GuardHost {
	return {
		cwd: process.cwd(),
		mode: "print",
		hasUI: false,
		select: async () => undefined,
		notify: () => undefined,
		alert: () => undefined,
		report: () => undefined,
	};
}

/**
 * A command run against temporary settings files, with a host that records what the user sees.
 * With `panel`, Pi has a terminal: the big menu is drawn (each page is recorded) and answers
 * with the scripted results in turn.
 */
function setup(t: TestContext, options: { project?: boolean; userFile?: boolean; panel?: Array<ScreenResult | undefined | Error> } = {}) {
	const files: Record<string, string> = {};
	if (options.userFile !== false) files[USER_FILE] = "{}";
	if (options.project) files[PROJECT_FILE] = "{}";
	const { dir, cleanup } = makeProject(files);
	t.after(cleanup);

	const store = new ConfigStore(join(dir, USER_FILE), options.project ? join(dir, PROJECT_FILE) : undefined);
	store.load();
	const guard = new FileGuard(store.config, dir);
	const seen = {
		notes: [] as string[],
		shown: [] as string[][],
		menus: [] as string[][],
		titles: [] as string[],
		pages: [] as Array<{ page: ScreenPage; index: number }>,
	};
	/** Answers to the menu's questions, in order. */
	const script: Array<string | undefined> = [];
	const panel = [...(options.panel ?? [])];
	const host: CommandHost = {
		cwd: dir,
		hasUI: true,
		hasProjectConfig: () => options.project === true,
		select: async (title, choices) => {
			seen.titles.push(title);
			seen.menus.push([...choices]);
			return script.shift();
		},
		input: async () => script.shift(),
		notify: (message, type) => seen.notes.push(`${type ?? "info"}: ${message}`),
		show: (lines) => seen.shown.push(lines),
		screen: options.panel
			? async (page, index) => {
					seen.pages.push({ page, index });
					const next = panel.shift();
					if (next instanceof Error) throw next;
					return next;
				}
			: undefined,
	};
	const run = (args: string) => runFileGuardCommand(args, store, guard, host);
	const lastNote = () => seen.notes.at(-1) ?? "";
	const userSettings = () => JSON.parse(readProject(dir, USER_FILE) ?? "{}") as Record<string, unknown>;
	const projectSettings = () => JSON.parse(readProject(dir, PROJECT_FILE) ?? "null") as Record<string, unknown> | null;
	return { dir, store, guard, seen, script, run, lastNote, userSettings, projectSettings };
}

test("status and help are shown, not saved", async (t) => {
	const { seen, run, userSettings } = setup(t, { userFile: false });
	await run("status");
	assert.equal(seen.shown[0]?.[0], "FileGuard is ON");
	await run("help");
	assert.match(seen.shown[1]?.join("\n") ?? "", /\/fileguard add <types or paths\.\.\.>/);
	await run("nonsense");
	assert.match(seen.shown[2]?.[0] ?? "", /unknown command "nonsense"/);
	assert.equal(seen.shown.length, 3);
	// Nothing was written: the user's file still does not exist.
	assert.deepEqual(userSettings(), {});
});

test("file types can be protected, made notify-only, and dropped", async (t) => {
	const { store, guard, lastNote, run, userSettings } = setup(t);

	await run("add pdf .PARquet");
	assert.deepEqual(store.config.ask.slice(-2), ["pdf", "parquet"]);
	assert.match(lastNote(), /asks before reading: pdf, parquet/);
	assert.deepEqual(userSettings().ask, [...store.config.ask]);

	await run("notify json");
	assert.deepEqual(store.config.notify, ["json"]);
	assert.match(lastNote(), /only notifies about: json/);

	// Making a type ask-first moves it out of the notify list.
	await run("add json");
	assert.deepEqual(store.config.notify, []);
	assert.equal(store.config.ask.includes("json"), true);

	await run("remove csv tsv");
	assert.equal(store.config.ask.includes("csv"), false);
	assert.equal(store.config.ask.includes("tsv"), false);
	assert.match(lastNote(), /no longer protects: csv, tsv/);
	// The guard follows at once.
	assert.equal((await guard.inspect("read", { path: "x.csv" }, quietHost())).action, "allow");

	await run("remove csv");
	assert.match(lastNote(), /no longer protects: csv/);
});

test("a file type that another settings file insists on cannot be dropped", async (t) => {
	const { store, lastNote, run, projectSettings } = setup(t, { project: true });
	await run("add --local pdf");
	assert.deepEqual(projectSettings()?.ask, ["pdf"]);
	// `csv` is not in the project's own list, so the project cannot remove it.
	await run("remove --local csv");
	assert.match(lastNote(), /csv is also set in your user settings, which cannot be overridden from here\./);
	assert.equal(store.config.ask.includes("csv"), true);
	// Removing the project's own type works.
	await run("remove --local pdf");
	assert.deepEqual(projectSettings()?.ask, []);
});

test("files can be set to be always blocked, by type or by path", async (t) => {
	const { store, guard, lastNote, run, userSettings } = setup(t);
	const neverRead = (path: string) =>
		guard.inspect("read", { path }, { ...quietHost(), hasUI: true }).then((decision) => {
			assert.match(decision.reason ?? "", /must never be read/, path);
			return decision.action;
		});

	await run("deny parquet data\\raw\\ **/*secret*");
	assert.deepEqual(store.config.deny, ["parquet", "data/raw/", "**/*secret*"]);
	assert.match(lastNote(), /now always blocks: parquet, data\/raw\/, \*\*\/\*secret\*/);
	// Backslashes become slashes, and only the list that changed is written.
	assert.deepEqual(userSettings(), { deny: ["parquet", "data/raw/", "**/*secret*"] });
	assert.equal(await neverRead("x.parquet"), "block");
	assert.equal(await neverRead("data/raw/a.csv"), "block");
	assert.equal(await neverRead("config/my-secrets.txt"), "block");
	// Other files are not touched: a CSV outside the folder only asks.
	const asked = await guard.inspect("read", { path: "sales.csv" }, { ...quietHost(), hasUI: true });
	assert.doesNotMatch(asked.reason ?? "", /must never be read/);

	// An entry has one place: making it ask-first takes it off the blocked list, and vice versa.
	await run("add parquet");
	assert.deepEqual(store.config.deny, ["data/raw/", "**/*secret*"]);
	assert.equal(store.config.ask.includes("parquet"), true);
	await run("deny parquet");
	assert.deepEqual(store.config.deny, ["data/raw/", "**/*secret*", "parquet"]);
	assert.equal(store.config.ask.includes("parquet"), false);
	assert.deepEqual(userSettings().ask, store.config.ask);

	// Dropping works from every list.
	await run("remove parquet data/raw/");
	assert.deepEqual(store.config.deny, ["**/*secret*"]);
	assert.match(lastNote(), /no longer protects: parquet, data\/raw\//);
	assert.equal((await guard.inspect("read", { path: "x.parquet" }, quietHost())).action, "allow");
});

test("a folder can be protected by path", async (t) => {
	const { store, guard, lastNote, run, userSettings } = setup(t);
	await run("add private/ config/credentials.json");
	assert.deepEqual(store.config.ask.slice(-2), ["private/", "config/credentials.json"]);
	assert.match(lastNote(), /asks before reading: private\/, config\/credentials\.json/);
	assert.deepEqual(userSettings().ask, [...store.config.ask]);
	const asked = await guard.inspect("write", { path: "x.py", content: 'open("private/notes.txt")' }, { ...quietHost(), hasUI: true });
	assert.equal(asked.action, "block");
	// Anything that is not a file type or a path is left out.
	await run("add a|b pdf");
	assert.match(lastNote(), /asks before reading: pdf/);
	assert.equal(store.config.ask.includes("a|b"), false);
});

test("paths can be allowed and asked about again", async (t) => {
	const { store, lastNote, run, userSettings } = setup(t);
	await run("allow data/public/**");
	assert.deepEqual(store.config.allow, ["data/public/**"]);
	assert.deepEqual(userSettings().allow, ["data/public/**"]);
	await run("allow data/public/**");
	assert.deepEqual(store.config.allow, ["data/public/**"]);
	await run("unallow data/public/**");
	assert.deepEqual(store.config.allow, []);
	assert.match(lastNote(), /asks again for paths matching: data\/public\/\*\*/);
	await run("unallow nowhere");
	assert.match(lastNote(), /not in your never-ask list/);
});

test("switches change the guard's behaviour", async (t) => {
	const { store, guard, seen, run, userSettings, lastNote } = setup(t);
	const csv = { path: "x.csv" };
	const code = { path: "x.py", content: 'open("x.csv")' };

	await run("off");
	assert.equal(store.config.enabled, false);
	assert.equal(userSettings().enabled, false);
	assert.equal((await guard.inspect("read", csv, quietHost())).action, "allow");
	await run("on");
	assert.equal((await guard.inspect("read", csv, quietHost())).action, "block");

	await run("direct off");
	assert.equal((await guard.inspect("read", csv, quietHost())).action, "allow");
	assert.equal((await guard.inspect("write", code, quietHost())).action, "block");
	await run("shell code");
	assert.equal(store.config.shell, "code");
	assert.match(lastNote(), /now inspects the code in shell commands\./);
	await run("no-ui allow");
	assert.equal(store.config.noUi, "allow");
	assert.match(lastNote(), /now allows calls when Pi has no window to ask in\./);
	assert.equal((await guard.inspect("write", code, quietHost())).action, "allow");
	await run("imports 3");
	assert.equal(store.config.followImports, 3);
	assert.match(lastNote(), /now follows 3 level\(s\) of local imports\./);
	await run("bell off");
	assert.equal(store.config.bell, false);
	assert.match(lastNote(), /bell is now off\./);
	await run("desktop on");
	assert.equal(store.config.desktop, true);
	assert.match(lastNote(), /desktop notifications are now on\./);
	assert.equal(userSettings().desktop, true);

	// What to do about a read whose name the code builds at run time.
	const built = { path: "built.py", content: 'open(folder + "/" + name)' };
	await run("runtime block");
	assert.equal(store.config.runtimeNames, "block");
	assert.match(lastNote(), /now blocks code that reads files whose names are built at run time\./);
	assert.equal((await guard.inspect("write", built, quietHost())).action, "block");
	await run("runtime off");
	assert.match(lastNote(), /now says nothing about code that reads files whose names are built at run time\./);
	assert.equal((await guard.inspect("write", built, quietHost())).action, "allow");
	assert.equal(userSettings().runtimeNames, "off");
	assert.equal(seen.notes.filter((note) => note.startsWith("error")).length, 0);
});

test("forget drops the session's approvals", async (t) => {
	const { guard, lastNote, run } = setup(t);
	await run("forget");
	assert.match(lastNote(), /no approvals to forget/);
	guard.restoreApprovals(["/tmp/a.csv"]);
	await run("forget");
	assert.equal(guard.approvals().length, 0);
	assert.match(lastNote(), /forgot 1 approval/);
});

test("wrong arguments get a usage line instead of a change", async (t) => {
	const { store, lastNote, run } = setup(t);
	const before = JSON.stringify(store.config);
	for (const args of ["add", "add a|b", "deny", "remove", "remove a|b", "allow", "unallow", "direct", "direct maybe", "shell", "shell some", "no-ui", "no-ui maybe", "runtime", "runtime maybe", "imports", "imports 9", "imports x"]) {
		await run(args);
		assert.match(lastNote(), /^warning: Usage: \/fileguard /, args);
	}
	assert.equal(JSON.stringify(store.config), before);
});

test("--local needs a trusted project", async (t) => {
	const { lastNote, run } = setup(t);
	await run("add --local pdf");
	assert.match(lastNote(), /^warning: FileGuard: --local needs a trusted project/);
});

test("allow --local is refused, because a project cannot turn prompts off", async (t) => {
	const { projectSettings, lastNote, run } = setup(t, { project: true });
	await run("allow --local data/**");
	assert.match(lastNote(), /^warning: FileGuard: a project's settings cannot turn prompts off\. Drop --local to never ask for data\/\*\*/);
	// Nothing was written to the project's file; the user's own settings remain the place for it.
	assert.deepEqual(projectSettings(), {});
	await run("allow data/**");
	assert.match(lastNote(), /never asks for paths matching: data\/\*\*/);
});

test("a settings file that cannot be written is reported", async (t) => {
	const { dir, lastNote, run } = setup(t);
	// A directory in place of the settings file makes writing to it fail.
	rmSync(join(dir, USER_FILE));
	mkdirSync(join(dir, USER_FILE));
	await run("add pdf");
	assert.match(lastNote(), /^error: FileGuard could not save the settings: /);
});

test("settings survive a reload", async (t) => {
	const { dir, run } = setup(t);
	await run("add pdf");
	await run("shell off");
	const reloaded = new ConfigStore(join(dir, USER_FILE));
	reloaded.load();
	assert.equal(reloaded.config.ask.includes("pdf"), true);
	assert.equal(reloaded.config.shell, "off");
});

test("without arguments the menu opens; Close or Escape closes it", async (t) => {
	const { store, seen, script, run } = setup(t);
	// Protecting asks which files, then how they are treated.
	script.push("Protect files…", "pdf parquet, private/", "Ask me first", "Close");
	await run("");
	assert.equal(store.config.ask.includes("pdf"), true);
	assert.equal(store.config.ask.includes("parquet"), true);
	assert.equal(store.config.ask.includes("private/"), true);
	assert.equal(seen.menus.length, 3);
	assert.deepEqual(seen.menus[0], [
		"Protect files…",
		"Pick a file or folder in this project…",
		"Stop protecting files…",
		"Never ask about a file or folder…",
		"Change how FileGuard behaves…",
		"Turn FileGuard off",
		"Close",
	]);
	assert.equal(seen.titles[1], "When Pi wants to read pdf, parquet, private/:");
	assert.deepEqual(seen.menus[1], ["Ask me first", "Only notify me, and let Pi go ahead", "Always block, without asking", "Back"]);
	// The heading shows the new list, continued on an indented line when it is long.
	assert.match(seen.titles[2] ?? "", /\nAsk before reading: csv, tsv, xlsx, xlsm, xls, docx, doc, pdf, parquet\n  private\/\n/);

	// Escape closes the menu without changing anything.
	const before = JSON.stringify(store.config);
	script.push(undefined);
	await run("");
	assert.equal(seen.menus.length, 4);
	assert.equal(JSON.stringify(store.config), before);
});

test("in the menu, files are protected by saying which, then how", async (t) => {
	const { store, seen, script, run } = setup(t);
	script.push(
		"Protect files…",
		"pdf",
		"Only notify me, and let Pi go ahead",
		// Protecting a file again shows how it is treated now, marked; Back leaves it as it is.
		"Protect files…",
		"pdf",
		"Back",
		// Several files at once, and one of them changes list.
		"Protect files…",
		"parquet pdf",
		"Always block, without asking",
		// Each rule says how it treats its files.
		"Stop protecting files…",
		"pdf  (always blocks)",
		"Never ask about a file or folder…",
		"build/**",
		"Ask again about a file or folder…",
		"build/**",
		// Something that is neither a file type nor a path gets a hint, not a rule.
		"Protect files…",
		"a|b",
		"Close",
	);
	await run("");
	assert.deepEqual(store.config.notify, []);
	assert.deepEqual(store.config.deny, ["parquet"]);
	assert.equal(store.config.ask.includes("pdf"), false);
	assert.deepEqual(store.config.allow, []);
	assert.deepEqual(seen.notes, [
		"info: FileGuard only notifies about: pdf",
		"info: FileGuard now always blocks: parquet, pdf",
		"info: FileGuard no longer protects: pdf",
		"info: FileGuard never asks for paths matching: build/**",
		"info: FileGuard asks again for paths matching: build/**",
		"warning: FileGuard: give a file type (pdf), a folder (private/) or a name pattern (**/*secret*).",
	]);
	assert.equal(seen.titles[1], "When Pi wants to read pdf:");
	assert.deepEqual(seen.menus[1], ["Ask me first", "Only notify me, and let Pi go ahead", "Always block, without asking", "Back"]);
	assert.deepEqual(seen.menus[3], ["Ask me first", "Only notify me, and let Pi go ahead  (now)", "Always block, without asking", "Back"]);
	assert.equal(seen.titles[5], "When Pi wants to read parquet, pdf:");
	assert.equal(seen.titles[7], "Stop protecting which files?");
	assert.deepEqual(seen.menus[7]?.slice(-3), ["parquet  (always blocks)", "pdf  (always blocks)", "Back"]);
	assert.deepEqual(seen.menus[10], ["build/**", "Back"]);
	// The heading follows: pdf is no longer asked about, and one file is always blocked.
	assert.match(seen.titles.at(-1) ?? "", /^FileGuard is ON\nAsk before reading: csv, tsv, xlsx, xlsm, xls, docx, doc\nAlways block: parquet · Notify only: \(none\)$/);
});

test("in the menu, each behaviour is chosen from its possible values, the current one marked", async (t) => {
	const { store, seen, script, run } = setup(t);
	script.push(
		"Change how FileGuard behaves…",
		"Shell commands: every protected file named is checked",
		"Only commands that run code, such as python script.py",
		"Code that builds file names at run time: tells me first",
		"Block it",
		"Files imported by a script: checked 1 level deep",
		"3 levels deep",
		"Terminal bell when a prompt appears: on",
		"Off",
		"Overwriting protected files: ask me first",
		"Let it through without asking",
		// Back from a question leaves the value as it is; Back from the page returns to the menu.
		"When Pi has no window to ask in: blocks the call",
		"Back",
		"Back",
		"Turn FileGuard off",
		"Close",
	);
	await run("");
	assert.equal(store.config.shell, "code");
	assert.equal(store.config.runtimeNames, "block");
	assert.equal(store.config.followImports, 3);
	assert.equal(store.config.bell, false);
	assert.equal(store.config.overwrites, false);
	assert.equal(store.config.noUi, "block");
	assert.equal(store.config.enabled, false);
	assert.equal(seen.notes.at(-1), "info: FileGuard is now off.");
	assert.equal(seen.notes.filter((note) => note.startsWith("error")).length, 0);

	// The page shows each setting with its value in words, and a question marks the current value.
	assert.equal(seen.titles[1], "How should FileGuard behave? Choose a line to change it.");
	assert.deepEqual(seen.menus[1]?.slice(0, 4), [
		"Overwriting protected files: ask me first",
		"Pi's own read and search tools: ask me first",
		"Shell commands: every protected file named is checked",
		"Code that builds file names at run time: tells me first",
	]);
	assert.equal(seen.titles[2], "Which shell commands should be checked for protected files?");
	assert.deepEqual(seen.menus[2], [
		"Every command that names a protected file, even to copy it  (now)",
		"Only commands that run code, such as python script.py",
		"None",
		"Back",
	]);
	assert.ok(seen.menus[3]?.includes("Shell commands: only the code they run is checked"));
	assert.equal(seen.titles[4], "Code can read files whose names it builds while it runs, for example\nfrom a variable. What should happen then?");
	assert.ok(seen.menus[5]?.includes("Code that builds file names at run time: blocks it"));
	assert.deepEqual(seen.menus[6], ["Not at all", "1 level deep  (now)", "2 levels deep", "3 levels deep", "4 levels deep", "5 levels deep", "Back"]);
	assert.ok(seen.menus[7]?.includes("Files imported by a script: checked 3 levels deep"));
	assert.equal(seen.titles[8], "Ring the terminal bell when a prompt appears?");
	assert.deepEqual(seen.menus[8], ["On  (now)", "Off", "Back"]);
	assert.equal(seen.titles[10], "Before Pi overwrites a protected file that is already there:");
	assert.deepEqual(seen.menus[10], ["Ask me first  (now)", "Let it through without asking", "Back"]);
	assert.ok(seen.menus[11]?.includes("Overwriting protected files: only always-block files are stopped"));
	assert.deepEqual(seen.menus[12], ["Block the call  (now)", "Let it go ahead", "Back"]);
	// The first page offers to turn the guard on again, and says that it is off.
	assert.ok(seen.menus.at(-1)?.includes("Turn FileGuard on"));
	assert.match(seen.titles.at(-1) ?? "", /^FileGuard is OFF\n/);
});

test("the menu stays short enough for a small terminal window", async (t) => {
	const { store, guard, seen, script, run } = setup(t);
	assert.equal(menuTitle(store), "FileGuard is ON\nAsk before reading: csv, tsv, xlsx, xlsm, xls, docx, doc\nAlways block: (none) · Notify only: (none)");
	// Entries with nothing to act on are left out.
	assert.deepEqual(menuOptions(store, guard), [
		"Protect files…",
		"Pick a file or folder in this project…",
		"Stop protecting files…",
		"Never ask about a file or folder…",
		"Change how FileGuard behaves…",
		"Turn FileGuard off",
		"Close",
	]);
	guard.restoreApprovals(["/tmp/a.csv", "/tmp/b.csv"]);
	await run("allow build/**");
	await run("deny parquet");
	const full = menuOptions(store, guard);
	assert.deepEqual(full, [
		"Protect files…",
		"Pick a file or folder in this project…",
		"Stop protecting files…",
		"Never ask about a file or folder…",
		"Ask again about a file or folder…",
		forgetLabel(2),
		"Change how FileGuard behaves…",
		"Turn FileGuard off",
		"Close",
	]);
	// A project's settings cannot turn prompts off, so its menu does not offer it.
	assert.equal(menuOptions(store, guard, "project").includes("Never ask about a file or folder…"), false);
	// Pi draws the menu in place of the input box, with seven lines of frame around it. In a
	// terminal of 24 rows that leaves room for Pi's own header and footer.
	const rows = (title: string, options: string[]) => title.split("\n").length + options.length + 7;
	assert.ok(rows(menuTitle(store), full) <= 22, `the menu needs ${rows(menuTitle(store), full)} rows`);
	script.push("Change how FileGuard behaves…", "Back", "Close");
	await run("");
	const page = seen.menus[1] ?? [];
	assert.equal(page.length, 9);
	assert.equal(page.at(-1), "Back");
	assert.ok(rows("How should FileGuard behave? Choose a line to change it.", page) <= 22);
	assert.ok([...full, ...page].every((line) => line.length <= 70), [...full, ...page].find((line) => line.length > 70));
	// With nothing protected, there is nothing to stop.
	await run("remove csv tsv xlsx xlsm xls docx doc parquet");
	assert.equal(menuOptions(store, guard).includes("Stop protecting files…"), false);
});

test("a long list of file types continues on the next line", async (t) => {
	const { store, run } = setup(t);
	const types = ["csv", "tsv", "xlsx", "xlsm", "xls", "docx", "doc", "pdf", "parquet", "json", "xml", "txt", "md", "log", "db", "sqlite"];
	await run("add " + types.join(" "));
	const lines = menuTitle(store).split("\n");
	assert.equal(lines[1], "Ask before reading: csv, tsv, xlsx, xlsm, xls, docx, doc, pdf, parquet, json");
	assert.equal(lines[2], "  xml, txt, md, log, db, sqlite");
	assert.equal(lines[3], "Always block: (none) · Notify only: (none)");
	assert.ok(lines.every((line) => line.length <= 76), lines.join("\n"));
});

test("the menu offers to forget approvals only when there are some", async (t) => {
	const { guard, seen, lastNote, script, run } = setup(t);
	script.push("Close");
	await run("");
	assert.equal(seen.menus[0]?.some((entry) => /approval/.test(entry)), false);
	guard.restoreApprovals(["/tmp/a.csv"]);
	script.push(FORGET, "Close");
	await run("");
	assert.equal(guard.approvals().length, 0);
	assert.match(lastNote(), /forgot 1 approval/);
	assert.equal(seen.menus[1]?.includes(FORGET), true);
});

test("in the panel, files are protected by saying which, then how; the first page shows the result", async (t) => {
	const { store, seen, script, run } = setup(t, { panel: [pick(0), pick(2), pick(6)] });
	script.push("pdf parquet");
	await run("");
	// Three pages, and no dialog.
	assert.equal(seen.menus.length, 0);
	assert.equal(seen.pages.length, 3);
	const [first, protect, after] = seen.pages;
	assert.equal(first?.page.heading, "FileGuard");
	assert.equal(first?.page.on, true);
	assert.equal(first?.page.esc, "close");
	assert.equal(first?.index, 0);
	assert.deepEqual(first?.page.cards?.map((card) => [card.title, card.ink, card.entries, card.empty]), [
		["ASK FIRST", "accent", [...store.config.ask], "(none)"],
		["ALWAYS BLOCK", "error", [], "(none)"],
		["ONLY NOTIFY", "warning", [], "(none)"],
	]);
	assert.deepEqual(
		first?.page.items.map((item) => `${item.icon} ${item.label}`),
		[
			"⊕ Protect files…",
			"⌂ Pick a file or folder in this project…",
			"⊖ Stop protecting files…",
			"✓ Never ask about a file or folder…",
			"≡ Change how FileGuard behaves…",
			"○ Turn FileGuard off",
			"× Close",
		],
	);
	// Every entry says what it does.
	assert.ok(first?.page.items.every((item) => typeof item.help?.[0] === "string" && item.help[0].endsWith(".")));
	// The page that asks how to treat the files: each choice with its icon and what it means.
	assert.equal(protect?.page.heading, "Protect files");
	assert.equal(protect?.page.question, "When Pi wants to read pdf, parquet:");
	assert.deepEqual(
		protect?.page.items.map((item) => [item.icon, item.label, item.now, item.state, item.help]),
		[
			["?", "Ask me first", false, "on", ["A prompt appears, and Pi waits for your answer."]],
			["!", "Only notify me, and let Pi go ahead", false, "warn", ["You are told, and the call goes ahead."]],
			["⊘", "Always block, without asking", false, "bad", ["The call is cancelled. You get a warning, and Pi is told why."]],
		],
	);
	assert.equal(protect?.index, 0);
	// Back on the first page, which says what changed and shows it.
	assert.deepEqual(store.config.deny, ["pdf", "parquet"]);
	assert.deepEqual(after?.page.note, { text: "FileGuard now always blocks: pdf, parquet", kind: "success" });
	assert.deepEqual(after?.page.cards?.map((card) => card.entries), [[...store.config.ask], ["pdf", "parquet"], []]);
	// The pointer stays on the entry that was chosen.
	assert.equal(after?.index, 0);
	assert.equal(after?.page.items.at(-1)?.label, "Close");
	assert.deepEqual(seen.notes, []);
});

test("in the panel, a file that is protected already is the current choice; Escape changes nothing", async (t) => {
	const { store, seen, script, run } = setup(t, { panel: [pick(0), leave, leave] });
	await run("deny parquet");
	const before = JSON.stringify(store.config);
	script.push("pdf parquet");
	await run("");
	// pdf is asked about and parquet always blocked: there is no single current choice.
	assert.deepEqual(seen.pages[1]?.page.items.map((item) => item.now), [false, false, false]);
	assert.equal(seen.pages[1]?.index, 0);
	assert.equal(seen.pages.length, 3);
	assert.equal(seen.pages[2]?.page.note, undefined);
	assert.equal(seen.pages[2]?.index, 0);
	assert.equal(JSON.stringify(store.config), before);

	// One file, on one list: its choice is the current one, and the pointer starts there.
	const again = setup(t, { panel: [pick(0), leave, leave] });
	await again.run("deny parquet");
	again.script.push("parquet");
	await again.run("");
	assert.deepEqual(again.seen.pages[1]?.page.items.map((item) => item.now), [false, false, true]);
	assert.equal(again.seen.pages[1]?.index, 2);

	// Pi's input box cancelled: the first page again, with nothing to say.
	const cancelled = setup(t, { panel: [pick(0), leave] });
	await cancelled.run("");
	assert.equal(cancelled.seen.pages.length, 2);
	assert.equal(cancelled.seen.pages[1]?.page.note, undefined);
});

test("in the panel, something that is neither a file type nor a path is said on the first page", async (t) => {
	const { store, seen, script, run } = setup(t, { panel: [pick(0), pick(6)] });
	const before = JSON.stringify(store.config);
	script.push("a|b");
	await run("");
	assert.equal(seen.pages.length, 2);
	assert.deepEqual(seen.pages[1]?.page.note, { text: "Give a file type (pdf), a folder (private/) or a name pattern (**/*secret*).", kind: "warning" });
	assert.equal(JSON.stringify(store.config), before);
});

test("in the panel, each rule says how it treats its files; choosing one drops it", async (t) => {
	const { store, seen, run } = setup(t, { panel: [pick(2), pick(7), leave] });
	await run("deny parquet");
	await run("");
	assert.deepEqual(store.config.deny, []);
	assert.equal(seen.pages[1]?.page.heading, "Stop protecting files");
	assert.equal(seen.pages[1]?.page.question, "Enter drops the rule:");
	// The rules in the order of the three lists, each with the icon and the words of its list:
	// the seven types asked about, then the one always blocked.
	const rules = seen.pages[1]?.page.items ?? [];
	assert.equal(rules.length, 8);
	assert.deepEqual(rules[0], { icon: "?", label: "csv", value: "asks first", state: "on", help: ["A prompt appears, and Pi waits for your answer."] });
	assert.deepEqual(rules.slice(-2).map((item) => [item.icon, item.label, item.value, item.state]), [
		["?", "doc", "asks first", "on"],
		["⊘", "parquet", "always blocks", "bad"],
	]);
	assert.equal(seen.pages[2]?.page.note?.text, "FileGuard no longer protects: parquet");
	assert.equal(seen.pages[2]?.page.index, 2);
	// Nothing left to drop: the entry is gone from the first page.
	assert.equal(seen.pages[2]?.page.items.some((item) => item.label === "Stop protecting files…"), true);
	await run("remove csv tsv xlsx xlsm xls docx doc");
	assert.equal(menuOptions(store, new FileGuard(store.config, process.cwd())).includes("Stop protecting files…"), false);
});

test("in the panel, each behaviour shows its value; a value is chosen from its possible values", async (t) => {
	const { store, seen, run } = setup(t, { panel: [pick(4), pick(2), pick(1), leave, pick(6)] });
	await run("");
	assert.equal(store.config.shell, "code");
	assert.deepEqual(
		seen.pages.map(({ page }) => page.heading),
		["FileGuard", "How FileGuard behaves", "Shell commands", "How FileGuard behaves", "FileGuard"],
	);
	const [, list, values, changed, main] = seen.pages;
	assert.deepEqual(
		list?.page.items.map((item) => [item.icon, item.label, item.value, item.state]),
		[
			["✎", "Overwriting protected files", "ask me first", "on"],
			["/", "Pi's own read and search tools", "ask me first", "on"],
			[">", "Shell commands", "every command", "on"],
			["*", "Code that builds file names at run time", "tell me", "warn"],
			["↳", "Files imported by a script", "1 level deep", "on"],
			["□", "When Pi has no window to ask in", "block the call", "on"],
			["♪", "Terminal bell when a prompt appears", "on", "on"],
			["!", "Desktop notification when a prompt appears", "off", "off"],
		],
	);
	assert.equal(list?.index, 0);
	// The values: the current one is the filled dot, and each says what it means.
	assert.equal(values?.page.question, "Which shell commands should be checked for protected files?");
	assert.deepEqual(
		values?.page.items.map((item) => [item.icon, item.label, item.state, item.value, item.now]),
		[
			["●", "Every command that names a protected file, even to copy it", "on", undefined, undefined],
			["○", "Only commands that run code, such as python script.py", "off", undefined, undefined],
			["○", "None", "off", undefined, undefined],
		],
	);
	assert.ok(values?.page.items.every((item) => item.help?.length === 1));
	assert.equal(values?.index, 0);
	// Back on the behaviours: the new value, and what changed. The pointer stayed on the setting.
	assert.equal(changed?.page.items[2]?.value, "only code");
	assert.deepEqual(changed?.page.note, { text: "FileGuard now inspects the code in shell commands.", kind: "success" });
	assert.equal(changed?.index, 2);
	// Back on the first page, which still says what changed, with the pointer where it was.
	assert.equal(main?.index, 4);
	assert.equal(main?.page.note?.text, "FileGuard now inspects the code in shell commands.");
	assert.equal(seen.menus.length, 0);
});

test("in the panel, turning the guard off shows in the frame, in the entry, and in a line", async (t) => {
	const { store, seen, run } = setup(t, { panel: [pick(5), pick(6)] });
	await run("");
	assert.equal(store.config.enabled, false);
	assert.equal(seen.pages[0]?.page.on, true);
	const after = seen.pages[1]?.page;
	assert.equal(after?.on, false);
	assert.deepEqual(after?.note, { text: "FileGuard is now off.", kind: "success" });
	assert.deepEqual(after?.items.slice(5).map((item) => `${item.icon} ${item.label}`), ["● Turn FileGuard on", "× Close"]);
	assert.equal(seen.pages[1]?.index, 5);
});

test("in the panel, an exception is asked for in Pi's input box, and one of them removed by choosing it", async (t) => {
	const { store, seen, script, run } = setup(t, { panel: [pick(3), pick(4), pick(0), leave] });
	await run("allow data/public/**");
	script.push("fixtures/*.csv");
	await run("");
	// One question in Pi's input box, with the exception added; a new entry appeared after it.
	assert.deepEqual(seen.pages[1]?.page.note, { text: "FileGuard never asks for paths matching: fixtures/*.csv", kind: "success" });
	assert.deepEqual(seen.pages[1]?.page.items.slice(3, 6).map((item) => `${item.icon} ${item.label}`), [
		"✓ Never ask about a file or folder…",
		"↺ Ask again about a file or folder…",
		"≡ Change how FileGuard behaves…",
	]);
	// The exceptions, each chosen to be removed.
	assert.equal(seen.pages[2]?.page.heading, "Ask again about a file or folder");
	assert.equal(seen.pages[2]?.page.question, "Enter removes the exception:");
	assert.deepEqual(
		seen.pages[2]?.page.items.map((item) => [item.icon, item.label]),
		[
			["✓", "data/public/**"],
			["✓", "fixtures/*.csv"],
		],
	);
	assert.deepEqual(seen.pages[3]?.page.note, { text: "FileGuard asks again for paths matching: data/public/**", kind: "success" });
	assert.equal(seen.pages[3]?.page.index, 4);
	assert.deepEqual(store.config.allow, ["fixtures/*.csv"]);
	// Escape from the first page, where the pointer stayed, ends the menu.
	assert.equal(seen.pages[3]?.page.heading, "FileGuard");
	assert.equal(seen.pages[3]?.page.index, 4);
	assert.equal(seen.pages.length, 4);
	assert.equal(seen.menus.length, 0);
});

/** Fills a project with folders and files to pick from, one of them with a name a rule cannot hold. */
function fillProject(dir: string): void {
	for (const path of ["sales.csv", "analyze.py", "notes.md", ".env", "my file.txt", "data/q1.xlsx", "data/raw/a.parquet", "docs/readme.md", ".git/config"]) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), "x\n");
	}
}

test("in the panel, a file of the project is picked from a list, then protected", async (t) => {
	// Open the picker, the folder data, the file q1.xlsx; always block it. Then look around and leave.
	const { dir, store, seen, run } = setup(t, { panel: [pick(1), pick(1), pick(3), pick(2), pick(1), pick(2), pick(1), leave, leave] });
	fillProject(dir);
	const root = basename(dir);
	await run("");
	// Folders first, then files, each by name; git's own folder is left out.
	const lines = (at: number) => (seen.pages[at]?.page.items ?? []).map((item) => [item.icon, item.label, item.value, item.state]);
	assert.deepEqual(
		seen.pages.map(({ page }) => `${page.heading}|${page.question ?? ""}`),
		[
			"FileGuard|",
			`Pick a file or folder|In ${root}/:`,
			`Pick a file or folder|In ${root}/data/:`,
			"Protect files|When Pi wants to read data/q1.xlsx:",
			"FileGuard|",
			`Pick a file or folder|In ${root}/:`,
			`Pick a file or folder|In ${root}/docs/:`,
			`Pick a file or folder|In ${root}/:`,
			"FileGuard|",
		],
	);
	assert.deepEqual(lines(1), [
		["▸", "agent", undefined, undefined],
		["▸", "data", undefined, undefined],
		["▸", "docs", undefined, undefined],
		["▯", ".env", undefined, undefined],
		["▯", "analyze.py", undefined, undefined],
		["▯", "my file.txt", undefined, undefined],
		["▯", "notes.md", undefined, undefined],
		// A file of a protected type says how it is treated now.
		["▯", "sales.csv", "asks first", "on"],
	]);
	assert.equal(seen.pages[1]?.page.items[1]?.help?.[0], "Enter opens the folder.");
	assert.equal(seen.pages[1]?.page.items[5]?.help?.[0], "A rule cannot hold this name. Protect its folder instead.");
	assert.equal(seen.pages[1]?.page.items[7]?.help?.[0], "Enter picks the file. You then choose how FileGuard treats it. It asks first now.");
	// Inside a folder: the folder itself, the folder above, then its entries.
	assert.deepEqual(lines(2), [
		["▸", "this folder", undefined, undefined],
		["↰", "..", undefined, undefined],
		["▸", "raw", undefined, undefined],
		["▯", "q1.xlsx", "asks first", "on"],
	]);
	assert.equal(seen.pages[2]?.page.items[0]?.help?.[0], "Enter protects this folder: every file in it, at any depth.");
	// The file is of a type that asks first, so that is the current choice.
	assert.deepEqual(seen.pages[3]?.page.items.map((item) => item.now), [true, false, false]);
	assert.equal(seen.pages[3]?.index, 0);
	assert.deepEqual(store.config.deny, ["data/q1.xlsx"]);
	assert.equal(seen.pages[4]?.page.note?.text, "FileGuard now always blocks: data/q1.xlsx");
	// A name with spaces is left as it is; .. goes back up.
	assert.deepEqual(lines(6), [
		["▸", "this folder", undefined, undefined],
		["↰", "..", undefined, undefined],
		["▯", "readme.md", undefined, undefined],
	]);
	assert.equal(seen.menus.length, 0);
});

test("in the panel, a folder is protected as a whole, and the picker then shows what that covers", async (t) => {
	const { dir, store, seen, run } = setup(t, { panel: [pick(1), pick(1), pick(0), pick(0), pick(1), pick(1), leave, leave] });
	fillProject(dir);
	await run("");
	assert.ok(store.config.ask.includes("data/"));
	assert.equal(seen.pages[3]?.page.question, "When Pi wants to read data/:");
	const lines = (at: number) => (seen.pages[at]?.page.items ?? []).map((item) => [item.icon, item.label, item.value, item.state]);
	// The folder, the folder inside it and its files all ask first now.
	assert.deepEqual(lines(5)?.[1], ["▸", "data", "asks first", "on"]);
	assert.deepEqual(lines(6), [
		["▸", "this folder", "asks first", "on"],
		["↰", "..", undefined, undefined],
		["▸", "raw", "asks first", "on"],
		["▯", "q1.xlsx", "asks first", "on"],
	]);
	assert.equal(seen.pages[6]?.page.items[0]?.help?.[0], "Enter protects this folder: every file in it, at any depth. Its files ask first now.");
	assert.equal(seen.pages[6]?.page.items[2]?.help?.[0], "Enter opens the folder. Its files ask first now.");
});

test("in the panel, leaving the picker changes nothing", async (t) => {
	const { dir, store, seen, run } = setup(t, { panel: [pick(1), pick(1), leave, leave] });
	fillProject(dir);
	const before = JSON.stringify(store.config);
	await run("");
	assert.equal(seen.pages.length, 4);
	assert.equal(seen.pages[3]?.page.note, undefined);
	assert.equal(JSON.stringify(store.config), before);
});

test("in the dialogs, a file of the project is picked from a list, then protected", async (t) => {
	const { dir, store, seen, script, run } = setup(t);
	fillProject(dir);
	const root = basename(dir);
	script.push(
		"Pick a file or folder in this project…",
		"▸ data",
		"▯ q1.xlsx  (asks first)",
		"Always block, without asking",
		// Looking around: into docs, and up again.
		"Pick a file or folder in this project…",
		"▸ docs",
		"↰ ..",
		"Back",
		"Close",
	);
	await run("");
	assert.equal(seen.titles[1], `In ${root}/:`);
	assert.deepEqual(seen.menus[1], ["▸ agent", "▸ data", "▸ docs", "▯ .env", "▯ analyze.py", "▯ my file.txt", "▯ notes.md", "▯ sales.csv  (asks first)", "Back"]);
	assert.equal(seen.titles[2], `In ${root}/data/:`);
	assert.deepEqual(seen.menus[2], ["▸ this folder", "↰ ..", "▸ raw", "▯ q1.xlsx  (asks first)", "Back"]);
	assert.equal(seen.titles[3], "When Pi wants to read data/q1.xlsx:");
	assert.deepEqual(seen.menus[3], ["Ask me first  (now)", "Only notify me, and let Pi go ahead", "Always block, without asking", "Back"]);
	assert.deepEqual(store.config.deny, ["data/q1.xlsx"]);
	assert.ok(seen.notes.includes("info: FileGuard now always blocks: data/q1.xlsx"));
	assert.equal(seen.titles[6], `In ${root}/docs/:`);
	assert.equal(seen.titles[7], `In ${root}/:`);
});

test("a terminal too small for the panel gets the dialogs instead, and a note says why", async (t) => {
	const { seen, script, run } = setup(t, { panel: [{ kind: "too-small" }] });
	script.push("Close");
	await run("");
	assert.equal(seen.pages.length, 1);
	assert.deepEqual(seen.notes, [
		`warning: FileGuard: the terminal is too small for the big menu, so this is the menu made of dialogs. A terminal of ${MIN_MENU_WIDTH} by ${MIN_MENU_HEIGHT} or more shows the panel.`,
	]);
	assert.equal(seen.menus.length, 1);
});

test("where Pi gives nothing to draw on, the menu is the dialogs, without a note", async (t) => {
	const { seen, script, run } = setup(t, { panel: [undefined] });
	script.push("Close");
	await run("");
	assert.equal(seen.pages.length, 1);
	assert.deepEqual(seen.notes, []);
	assert.equal(seen.menus.length, 1);
});

test("a panel that cannot be drawn is reported, and the dialogs take over", async (t) => {
	const { store, seen, script, run } = setup(t, { panel: [new Error("the screen went away")] });
	await run("add pdf");
	seen.notes.length = 0;
	script.push("Close");
	await run("");
	assert.deepEqual(seen.notes, ["warning: FileGuard could not show its panel (the screen went away), so this is the menu made of dialogs."]);
	assert.equal(seen.menus.length, 1);
	assert.equal(store.config.ask.includes("pdf"), true);
});

test("the setting `menu` decides how the menu looks, even where the panel could be drawn", async (t) => {
	const { store, seen, script, run } = setup(t, { panel: [pick(0)] });
	await run("menu dialogs");
	assert.equal(store.config.menu, "dialogs");
	assert.deepEqual(seen.notes, ["info: The /fileguard menu is now made of dialogs."]);
	script.push("Close");
	await run("");
	assert.equal(seen.pages.length, 0);
	assert.equal(seen.menus.length, 1);
	await run("menu screen");
	assert.equal(store.config.menu, "screen");
	assert.equal(seen.notes.at(-1), "info: The /fileguard menu is now a big panel in the middle of the terminal.");
	await run("menu big");
	assert.equal(seen.notes.at(-1), "warning: Usage: /fileguard menu screen|dialogs");
	assert.equal(store.config.menu, "screen");
});

test("status lines name the settings", (t) => {
	const { store, guard } = setup(t);
	assert.deepEqual(statusLines(store, guard), [
		"FileGuard is ON",
		`Ask before reading: ${store.config.ask.join(", ")}`,
		"Always block: (none)",
		"Notify only: (none)",
		"Never ask for: (none)",
		"Direct reads: on   Overwrites: on   Shell commands: all   Import levels: 1",
		"Bell: on   Desktop: off   Without a window: block",
		"Names built at run time: notify",
		"Approved this session: 0 path(s)",
	]);
});

test("completions suggest subcommands for the first word only", () => {
	assert.deepEqual(
		argumentCompletions("a")?.map((item) => item.value),
		["add", "allow"],
	);
	assert.deepEqual(
		argumentCompletions("de")?.map((item) => item.value),
		["deny", "desktop"],
	);
	assert.deepEqual(
		argumentCompletions("r")?.map((item) => item.value),
		["remove", "runtime"],
	);
	assert.deepEqual(
		argumentCompletions("m")?.map((item) => item.value),
		["menu"],
	);
	assert.deepEqual(
		argumentCompletions("o")?.map((item) => item.value),
		["on", "off", "overwrite"],
	);
	assert.equal(argumentCompletions("")?.length, 20);
	assert.equal(argumentCompletions("zzz"), null);
	assert.equal(argumentCompletions("add p"), null);
});
