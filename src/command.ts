/**
 * The `/fileguard` command: change which files are protected and how, and how the guard behaves,
 * without editing the JSON by hand.
 */

import { readdirSync, type Dirent } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
	type ConfigScope,
	type ConfigStore,
	type FileGuardConfig,
	type ListKey,
	normalizeEntry,
	type ProtectionKey,
	type RuntimeNamesLevel,
	type ShellLevel,
} from "./config.ts";
import type { FileGuard } from "./guard.ts";
import { MIN_MENU_HEIGHT, MIN_MENU_WIDTH, type NoteKind, type ScreenCard, type ScreenItem, type ScreenPage, type ScreenResult, type State } from "./page.ts";

/** What the command needs from Pi. */
export interface CommandHost {
	cwd: string;
	hasUI: boolean;
	/** Whether the project is trusted, so that `--local` has a file to write to. */
	hasProjectConfig(): boolean;
	select(title: string, options: string[]): Promise<string | undefined>;
	input(title: string, placeholder?: string): Promise<string | undefined>;
	notify(message: string, type?: "info" | "warning" | "error"): void;
	/** Shows lines that stay on screen until Pi starts working. */
	show(lines: string[]): void;
	/**
	 * Shows one page of the menu as a big panel, and answers with the entry chosen. Undefined where
	 * there is nothing to draw on, which is everywhere but a terminal.
	 */
	screen?(page: ScreenPage, index: number): Promise<ScreenResult | undefined>;
}

export const COMMAND_NAME = "fileguard";

const USAGE = [
	"FileGuard asks before Pi reads protected files, in code it writes or runs and directly,",
	"and blocks the files that are set never to be read.",
	"",
	"Every list takes file types (csv, pdf) and paths (private/, data/*.csv, **/*secret*).",
	"",
	"/fileguard                     open the settings menu",
	"/fileguard status              show the current settings",
	"/fileguard add <types or paths...>    ask before reading: pdf parquet private/",
	"/fileguard notify <types or paths...> only notify, without asking",
	"/fileguard deny <types or paths...>   always block, without asking: parquet private/",
	"/fileguard remove <types or paths...> stop protecting",
	"/fileguard allow <path>        never ask for a path or pattern: data/public/**",
	"/fileguard unallow <path>",
	"/fileguard on | off            turn the guard on or off",
	"/fileguard forget              forget this session's approvals",
	"/fileguard direct on|off       ask before the read and grep tools open a protected file",
	"/fileguard overwrite on|off    ask before Pi overwrites a protected file that is there",
	"/fileguard shell off|code|all  how much of a shell command to inspect",
	"/fileguard bell on|off         ring the terminal bell when a prompt appears",
	"/fileguard desktop on|off      also send a desktop notification",
	"/fileguard no-ui block|allow   what to do when Pi has no window to ask in",
	"/fileguard runtime notify|ask|block|off   what to do about file names built at run time",
	"/fileguard imports <0-5>       how many levels of local imports to scan",
	"/fileguard menu screen|dialogs  how the menu looks in a terminal: a big panel or dialogs",
	"",
	"Add --local to a command to change .pi/fileguard.json instead of your own settings file,",
	"except for allow: a project's settings cannot turn prompts off.",
].join("\n");

const SUBCOMMANDS: Array<[string, string]> = [
	["status", "show the current settings"],
	["add", "ask before reading these file types or paths"],
	["notify", "only notify about these file types or paths"],
	["deny", "always block these file types or paths"],
	["remove", "stop protecting these file types or paths"],
	["allow", "never ask for a path or pattern"],
	["unallow", "stop never-asking for a path or pattern"],
	["on", "turn the guard on"],
	["off", "turn the guard off"],
	["forget", "forget this session's approvals"],
	["direct", "ask before the read and grep tools open a protected file"],
	["overwrite", "ask before a protected file that is there is overwritten"],
	["shell", "how much of a shell command to inspect"],
	["bell", "ring the terminal bell when a prompt appears"],
	["desktop", "also send a desktop notification"],
	["no-ui", "what to do when Pi has no window to ask in"],
	["runtime", "what to do when code reads files whose names are built at run time"],
	["imports", "how many levels of local imports to scan"],
	["menu", "how the menu looks in a terminal: a big panel or dialogs"],
	["help", "show this text"],
];

/** Suggestions for the first word after `/fileguard`. */
export function argumentCompletions(prefix: string): Array<{ value: string; label: string; description: string }> | null {
	// Only the subcommand is completed; its arguments are file types and paths.
	if (/\s/.test(prefix)) return null;
	const items = SUBCOMMANDS.filter(([name]) => name.startsWith(prefix.toLowerCase())).map(([value, description]) => ({
		value,
		label: value,
		description,
	}));
	return items.length > 0 ? items : null;
}

/** The settings as a few readable lines. */
export function statusLines(store: ConfigStore, guard: FileGuard): string[] {
	const config = store.config;
	const onOff = (value: boolean) => (value ? "on" : "off");
	return [
		`FileGuard is ${config.enabled ? "ON" : "OFF"}`,
		`Ask before reading: ${config.ask.join(", ") || "(none)"}`,
		`Always block: ${config.deny.join(", ") || "(none)"}`,
		`Notify only: ${config.notify.join(", ") || "(none)"}`,
		`Never ask for: ${config.allow.join(", ") || "(none)"}`,
		`Direct reads: ${onOff(config.directReads)}   Overwrites: ${onOff(config.overwrites)}   Shell commands: ${config.shell}   Import levels: ${config.followImports}`,
		`Bell: ${onOff(config.bell)}   Desktop: ${onOff(config.desktop)}   Without a window: ${config.noUi}`,
		`Names built at run time: ${config.runtimeNames}`,
		`Approved this session: ${guard.approvals().length} path(s)`,
	];
}

interface Parsed {
	scope: ConfigScope;
	command: string | undefined;
	args: string[];
}

function parse(arguments_: string): Parsed {
	let scope: ConfigScope = "user";
	const words: string[] = [];
	for (const token of arguments_.split(/\s+/).filter(Boolean)) {
		if (token === "--local" || token === "-l") scope = "project";
		else words.push(token);
	}
	return { scope, command: words[0]?.toLowerCase(), args: words.slice(1) };
}

/** File types or path rules, in the form the settings keep them. Anything else is left out. */
function parseEntries(words: string[]): string[] {
	return words.map(normalizeEntry).filter((entry): entry is string => entry !== undefined);
}

function parseOnOff(word: string | undefined): boolean | undefined {
	if (word === "on" || word === "true" || word === "1") return true;
	if (word === "off" || word === "false" || word === "0") return false;
	return undefined;
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

type SwitchKey = "enabled" | "directReads" | "overwrites" | "bell" | "desktop" | "shell" | "noUi" | "followImports" | "runtimeNames" | "menu";

/** What a changed switch means, in words. */
function described(scope: ConfigScope, key: SwitchKey, value: FileGuardConfig[SwitchKey]): string {
	const where = scope === "project" ? " in this project" : "";
	const onOff = (flag: boolean) => (flag ? "on" : "off");
	switch (key) {
		case "enabled":
			return `FileGuard is now ${onOff(value === true)}${where}.`;
		case "directReads":
			return `FileGuard ${value === true ? "now asks before" : "no longer asks before"} the read and grep tools open a protected file${where}.`;
		case "overwrites":
			return `FileGuard ${value === true ? "now asks before" : "no longer asks before"} a protected file that is there is overwritten${where}.`;
		case "shell":
			return `FileGuard now inspects ${value === "off" ? "nothing in" : value === "code" ? "the code in" : "every protected file named in"} shell commands${where}.`;
		case "noUi":
			return `FileGuard now ${value === "block" ? "blocks" : "allows"} calls when Pi has no window to ask in${where}.`;
		case "runtimeNames":
			return `FileGuard now ${
				value === "off" ? "says nothing about" : value === "notify" ? "tells you about" : value === "ask" ? "asks about" : "blocks"
			} code that reads files whose names are built at run time${where}.`;
		case "followImports":
			return `FileGuard now follows ${String(value)} level(s) of local imports${where}.`;
		case "menu":
			return `The /fileguard menu is now ${value === "screen" ? "a big panel in the middle of the terminal" : "made of dialogs"}${where}.`;
		case "bell":
			return `The FileGuard bell is now ${onOff(value === true)}${where}.`;
		case "desktop":
			return `FileGuard desktop notifications are now ${onOff(value === true)}${where}.`;
	}
}

/** Everything the subcommands and the menu can change. Each returns what to tell the user. */
class Changes {
	private readonly store: ConfigStore;
	private readonly guard: FileGuard;
	private readonly scope: ConfigScope;

	constructor(store: ConfigStore, guard: FileGuard, scope: ConfigScope) {
		this.store = store;
		this.guard = guard;
		this.scope = scope;
	}

	private save(): void {
		this.store.save(this.scope);
		this.guard.setConfig(this.store.config);
	}

	private changeList(key: ListKey, change: (list: string[]) => string[]): void {
		const before = this.store.listFor(this.scope, key);
		const after = [...new Set(change(before))];
		// A list that nothing changes is left as it is, so the file stays short.
		if (before.length === after.length && before.every((entry, index) => entry === after[index])) return;
		this.store.setList(this.scope, key, after);
		this.save();
	}

	private get otherScope(): string {
		return this.scope === "user" ? "the project's .pi/fileguard.json" : "your user settings";
	}

	/** Puts entries on one of the lists of protected files, and takes them off the other two. */
	protect(entries: string[], target: ProtectionKey): string {
		for (const key of ["ask", "notify", "deny"] as ProtectionKey[]) {
			if (key !== target) this.changeList(key, (list) => list.filter((entry) => !entries.includes(entry)));
		}
		this.changeList(target, (list) => [...list, ...entries.filter((entry) => !list.includes(entry))]);
		const names = entries.join(", ");
		if (target === "deny") return `FileGuard now always blocks: ${names}`;
		return target === "notify" ? `FileGuard only notifies about: ${names}` : `FileGuard asks before reading: ${names}`;
	}

	unprotect(entries: string[]): string {
		for (const key of ["ask", "notify", "deny"] as ProtectionKey[]) {
			this.changeList(key, (list) => list.filter((entry) => !entries.includes(entry)));
		}
		const still = entries.filter((entry) => [...this.store.config.ask, ...this.store.config.notify, ...this.store.config.deny].includes(entry));
		if (still.length > 0) {
			return `FileGuard: ${still.join(", ")} is also set in ${this.otherScope}, which cannot be overridden from here.`;
		}
		return `FileGuard no longer protects: ${entries.join(", ")}`;
	}

	allow(pattern: string): string {
		this.changeList("allow", (list) => (list.includes(pattern) ? list : [...list, pattern]));
		return `FileGuard never asks for paths matching: ${pattern}`;
	}

	unallow(pattern: string): string {
		const before = this.store.listFor(this.scope, "allow");
		this.changeList("allow", (list) => list.filter((item) => item !== pattern));
		return before.includes(pattern) ? `FileGuard asks again for paths matching: ${pattern}` : `That pattern is not in ${this.scope === "user" ? "your" : "the project"} never-ask list.`;
	}

	set<K extends SwitchKey>(key: K, value: FileGuardConfig[K]): string {
		this.store.setValue(this.scope, key, value);
		this.save();
		return described(this.scope, key, value);
	}

	forget(): string {
		const count = this.guard.forgetApprovals();
		return count > 0 ? `FileGuard forgot ${count} approval(s).` : "FileGuard has no approvals to forget.";
	}
}

/** Runs `/fileguard`. */
export async function runFileGuardCommand(args: string, store: ConfigStore, guard: FileGuard, host: CommandHost): Promise<void> {
	const parsed = parse(args);
	if (parsed.scope === "project" && !host.hasProjectConfig()) {
		host.notify("FileGuard: --local needs a trusted project; its settings live in .pi/fileguard.json.", "warning");
		return;
	}
	const changes = new Changes(store, guard, parsed.scope);
	const { command, args: words } = parsed;

	if (command === undefined) {
		if (!host.hasUI) host.show(statusLines(store, guard));
		else if (store.config.menu === "screen" && host.screen) {
			// The panel needs a terminal. Where there is none, or where it does not fit, the menu is the dialogs.
			let outcome: MenuOutcome | undefined;
			try {
				outcome = await screenMenu(store, guard, host, changes, parsed.scope);
			} catch (error) {
				host.notify(`FileGuard could not show its panel (${messageOf(error)}), so this is the menu made of dialogs.`, "warning");
			}
			if (outcome !== "left") {
				if (outcome === "too-small") {
					host.notify(
						`FileGuard: the terminal is too small for the big menu, so this is the menu made of dialogs. A terminal of ${MIN_MENU_WIDTH} by ${MIN_MENU_HEIGHT} or more shows the panel.`,
						"warning",
					);
				}
				await menu(store, guard, host, changes, parsed.scope);
			}
		} else await menu(store, guard, host, changes, parsed.scope);
		return;
	}
	if (command === "help" || command === "--help" || command === "-h") {
		host.show(USAGE.split("\n"));
		return;
	}
	if (command === "status") {
		host.show(statusLines(store, guard));
		return;
	}

	// Every change goes through here, so a file that cannot be written is reported, not thrown.
	const announce = (message: string, type: "info" | "warning" | "error" = "info") => host.notify(message, type);
	const attempt = (change: () => string) => {
		try {
			announce(change());
		} catch (error) {
			announce(`FileGuard could not save the settings: ${messageOf(error)}`, "error");
		}
	};

	switch (command) {
		case "add":
		case "notify":
		case "deny": {
			const entries = parseEntries(words);
			if (entries.length === 0) {
				return announce(`Usage: /fileguard ${command} <file types or paths>, for example: pdf parquet private/`, "warning");
			}
			const target: ProtectionKey = command === "add" ? "ask" : command;
			return attempt(() => changes.protect(entries, target));
		}
		case "remove": {
			const entries = parseEntries(words);
			if (entries.length === 0) return announce("Usage: /fileguard remove <file types or paths>, for example: csv private/", "warning");
			return attempt(() => changes.unprotect(entries));
		}
		case "allow": {
			const pattern = words.join(" ").trim();
			if (!pattern) return announce("Usage: /fileguard allow <path or pattern>, for example: data/public/**", "warning");
			// A project's settings cannot turn prompts off, so they are not the place for this.
			if (parsed.scope === "project") return announce(`FileGuard: a project's settings cannot turn prompts off. Drop --local to never ask for ${pattern} in your own settings.`, "warning");
			return attempt(() => changes.allow(pattern));
		}
		case "unallow": {
			const pattern = words.join(" ").trim();
			if (!pattern) return announce("Usage: /fileguard unallow <path or pattern>", "warning");
			return attempt(() => changes.unallow(pattern));
		}
		case "on":
		case "off":
			return attempt(() => changes.set("enabled", command === "on"));
		case "forget":
			return announce(changes.forget());
		case "direct":
		case "overwrite":
		case "bell":
		case "desktop": {
			const value = parseOnOff(words[0]);
			if (value === undefined) return announce(`Usage: /fileguard ${command} on|off`, "warning");
			const key = command === "direct" ? "directReads" : command === "overwrite" ? "overwrites" : command;
			return attempt(() => changes.set(key, value));
		}
		case "shell": {
			const level = words[0];
			if (level !== "off" && level !== "code" && level !== "all") return announce("Usage: /fileguard shell off|code|all", "warning");
			return attempt(() => changes.set("shell", level));
		}
		case "no-ui": {
			const behavior = words[0];
			if (behavior !== "block" && behavior !== "allow") return announce("Usage: /fileguard no-ui block|allow", "warning");
			return attempt(() => changes.set("noUi", behavior));
		}
		case "runtime": {
			const level = words[0];
			if (level !== "notify" && level !== "ask" && level !== "block" && level !== "off") return announce("Usage: /fileguard runtime notify|ask|block|off", "warning");
			return attempt(() => changes.set("runtimeNames", level));
		}
		case "imports": {
			const levels = Number(words[0]);
			if (!Number.isInteger(levels) || levels < 0 || levels > 5) return announce("Usage: /fileguard imports <0-5>", "warning");
			return attempt(() => changes.set("followImports", levels));
		}
		case "menu": {
			const style = words[0];
			if (style !== "screen" && style !== "dialogs") return announce("Usage: /fileguard menu screen|dialogs", "warning");
			return attempt(() => changes.set("menu", style));
		}
		default:
			host.show([`FileGuard: unknown command "${command}".`, "", ...USAGE.split("\n")]);
	}
}

/*
 * The menu behind `/fileguard` without arguments.
 *
 * In a terminal it is a large panel drawn over the chat (see screen.ts): the lists in boxes, an
 * icon on each entry, and what the highlighted entry does. Everywhere else, and when the setting
 * `menu` asks for it, it is Pi's own dialogs, which have to fit in place of the input box: a
 * heading of three short lines, a handful of entries, and one question at a time.
 *
 * Both say the same in plain words, and neither switches anything blindly: a setting is chosen
 * from its possible values, with the current one marked.
 */

export const MENU = {
	protect: "Protect files…",
	pick: "Pick a file or folder in this project…",
	unprotect: "Stop protecting files…",
	allow: "Never ask about a file or folder…",
	unallow: "Ask again about a file or folder…",
	behaviour: "Change how FileGuard behaves…",
	turnOff: "Turn FileGuard off",
	turnOn: "Turn FileGuard on",
	close: "Close",
	back: "Back",
} as const;

/** The entry that forgets this session's approvals, which says how many there are. */
export function forgetLabel(count: number): string {
	return `Forget the ${count} ${count === 1 ? "approval" : "approvals"} given this session`;
}

/** A heading line longer than this continues on an indented line (an 80-column window has 78). */
const LINE_WIDTH = 76;

/** What an entry of the first page does. */
type Action = "protect" | "browse" | "unprotect" | "allow" | "unallow" | "forget" | "behaviour" | "toggle" | "close";

/** An entry of the first page: what it does, its icon, its label, and what the panel says about it. */
interface Entry {
	act: Action;
	icon: string;
	label: string;
	help: string;
}

/**
 * The three ways a protected file is treated: the list they go on, the choice that puts them
 * there, how a file on the list is treated (`how`, and `they` for the files of a folder), and what
 * the panel shows for the choice.
 */
const LEVELS: Array<{ level: ProtectionKey; choice: string; how: string; they: string; icon: string; help: string; state: State }> = [
	{ level: "ask", choice: "Ask me first", how: "asks first", they: "ask first", icon: "?", help: "A prompt appears, and Pi waits for your answer.", state: "on" },
	{ level: "notify", choice: "Only notify me, and let Pi go ahead", how: "only notifies", they: "only notify", icon: "!", help: "You are told, and the call goes ahead.", state: "warn" },
	{ level: "deny", choice: "Always block, without asking", how: "always blocks", they: "always block", icon: "⊘", help: "The call is cancelled. You get a warning, and Pi is told why.", state: "bad" },
];

/** The list an entry is on, when it is protected. */
function levelOf(config: FileGuardConfig, entry: string): ProtectionKey | undefined {
	return LEVELS.find(({ level }) => config[level].includes(entry))?.level;
}

/** A list on one line, continued on indented lines when the terminal is narrow. */
function listed(prefix: string, items: string[], separator: string): string[] {
	if (items.length === 0) return [`${prefix}(none)`];
	const lines: string[] = [];
	let line = prefix;
	for (const [index, item] of items.entries()) {
		if (index > 0 && line.length + separator.length + item.length > LINE_WIDTH) {
			lines.push(line);
			line = `  ${item}`;
		} else {
			line += (index > 0 ? separator : "") + item;
		}
	}
	lines.push(line);
	return lines;
}

/**
 * The menu's heading: whether the guard is on, and what it does when Pi wants to read a file. The
 * never-ask list and the session's approvals have entries of their own, so they are not here.
 */
export function menuTitle(store: ConfigStore): string {
	const config = store.config;
	const rest = [`Always block: ${config.deny.join(", ") || "(none)"}`, `Notify only: ${config.notify.join(", ") || "(none)"}`];
	return [`FileGuard is ${config.enabled ? "ON" : "OFF"}`, ...listed("Ask before reading: ", config.ask, ", "), ...listed("", rest, " · ")].join("\n");
}

/** The entries of the first page; the ones with nothing to act on are left out. */
function mainEntries(store: ConfigStore, guard: FileGuard, scope: ConfigScope): Entry[] {
	const config = store.config;
	const approvals = guard.approvals().length;
	const entries: Entry[] = [];
	entries.push({
		act: "protect",
		icon: "⊕",
		label: MENU.protect,
		help: "Type what Pi must ask about before reading: file types such as pdf, a folder such as private/, or a name pattern such as **/*secret*. Then say how FileGuard should treat them.",
	});
	entries.push({
		act: "browse",
		icon: "⌂",
		label: MENU.pick,
		help: "Walk through the folders of the project and pick a file or a folder, instead of typing its name. Then say how FileGuard should treat it.",
	});
	if (LEVELS.some(({ level }) => config[level].length > 0)) {
		entries.push({ act: "unprotect", icon: "⊖", label: MENU.unprotect, help: "Drop a rule. Each rule says how it treats its files now." });
	}
	// A project's settings cannot turn prompts off, so its menu has nothing to offer about it.
	if (scope === "user") {
		entries.push({ act: "allow", icon: "✓", label: MENU.allow, help: "An exception: FileGuard stays silent for one path or pattern, for example data/public/**." });
		if (config.allow.length > 0) entries.push({ act: "unallow", icon: "↺", label: MENU.unallow, help: "Remove an exception, so FileGuard asks again." });
	}
	if (approvals > 0) entries.push({ act: "forget", icon: "⌫", label: forgetLabel(approvals), help: "Pi asks again for the files you allowed earlier in this session." });
		entries.push({ act: "behaviour", icon: "≡", label: MENU.behaviour, help: "Overwriting a protected file, shell commands, code that builds file names at run time, the bell, and more." });
	entries.push(
		config.enabled
			? { act: "toggle", icon: "○", label: MENU.turnOff, help: "Pauses everything until you turn it on again. Nothing is asked and nothing is blocked." }
			: { act: "toggle", icon: "●", label: MENU.turnOn, help: "FileGuard checks again, with the rules it had." },
	);
	entries.push({ act: "close", icon: "×", label: MENU.close, help: "Leave the menu. Esc does the same." });
	return entries;
}

/** The labels of the first page, for the dialogs. */
export function menuOptions(store: ConfigStore, guard: FileGuard, scope: ConfigScope = "user"): string[] {
	return mainEntries(store, guard, scope).map(({ label }) => label);
}

/**
 * One setting, chosen from its possible values. The current value is marked, and the last entry
 * leaves without a change, as Escape does.
 */
async function choose<T>(host: CommandHost, title: string, choices: Array<{ value: T; label: string }>, current: T | undefined): Promise<T | undefined> {
	const withMark = (label: string) => `${label}  (now)`;
	const picked = await host.select(title, [...choices.map(({ label, value }) => (value === current ? withMark(label) : label)), MENU.back]);
	if (picked === undefined || picked === MENU.back) return undefined;
	return choices.find(({ label }) => picked === label || picked === withMark(label))?.value;
}

/** The question that asks how files are treated, and the treatment that is the current one: `covered` when it is known, as it is for a file picked from a folder, else the one they all share. */
function treatmentOf(store: ConfigStore, entries: string[], covered?: ProtectionKey): { question: string; current: ProtectionKey | undefined } {
	// A file that is protected already shows how it is treated now, so the same steps change that.
	const now = new Set(entries.map((entry) => levelOf(store.config, entry)));
	const lines = listed("When Pi wants to read ", entries, ", ");
	lines[lines.length - 1] += ":";
	return { question: lines.join("\n"), current: covered ?? (now.size === 1 ? [...now][0] : undefined) };
}

/** Asks which files to protect, then how they should be treated. */
async function protectFiles(store: ConfigStore, host: CommandHost, changes: Changes): Promise<void> {
	const answer = await host.input("Which files should FileGuard protect?", "pdf parquet private/");
	if (answer === undefined) return;
	const entries = parseEntries(answer.split(/[\s,]+/));
	if (entries.length === 0) {
		if (answer.trim() !== "") host.notify("FileGuard: give a file type (pdf), a folder (private/) or a name pattern (**/*secret*).", "warning");
		return;
	}
	await chooseTreatment(store, host, entries, changes);
}

/** Asks how files are treated, and protects them that way. */
async function chooseTreatment(store: ConfigStore, host: CommandHost, entries: string[], changes: Changes, covered?: ProtectionKey): Promise<void> {
	const { question, current } = treatmentOf(store, entries, covered);
	const level = await choose(host, question, LEVELS.map(({ level, choice }) => ({ value: level, label: choice })), current);
	if (level !== undefined) host.notify(changes.protect(entries, level));
}

/*
 * The picker: a file or folder of the project, chosen from a list instead of typed.
 */

/** One entry of the picker. */
interface Pick {
	name: string;
	kind: "folder" | "file";
	/** The rule it would add, as the lists hold it; empty for a name a rule cannot hold. */
	rule: string;
	/** How the strictest rule that covers it treats it, when one does. */
	level?: ProtectionKey;
}

/** A folder of the project as the picker lists it. */
interface Folder {
	/** Its path from the project folder, with slashes; empty for the project folder itself. */
	path: string;
	/** The folder itself, to protect everything in it; not offered for the project folder. */
	self?: Pick;
	/** The folders, then the files, each by name. */
	picks: Pick[];
	/** The entries beyond the limit, which are not listed. */
	more: number;
	/** Why the folder could not be listed, when it could not. */
	problem?: string;
}

/** What choosing an entry of the picker does: open a folder, or protect a file. */
interface Move {
	folder?: string;
	file?: string;
	/** How the file is treated now, which the page of the three choices marks as the current one. */
	level?: ProtectionKey;
}

/** The most entries the picker lists in one folder. */
const PICK_LIMIT = 300;
/** From the strictest to the mildest. */
const STRICTEST: ProtectionKey[] = ["deny", "ask", "notify"];

/** The rule that protects a file or folder of the project: a file of the project folder by `./name`, so that it is not taken for a file type. */
function ruleFor(folder: string, pick: Pick): string {
	const base = folder === "" ? (pick.kind === "file" ? "./" : "") : `${folder}/`;
	return normalizeEntry(`${base}${pick.name}${pick.kind === "folder" ? "/" : ""}`) ?? "";
}

/** How a folder rule is treated: by its own rule or by that of a folder above it, the strictest first. */
function folderTreatment(config: FileGuardConfig, rule: string): ProtectionKey | undefined {
	const parts = rule.split("/").filter(Boolean);
	const rules = parts.map((_, at) => `${parts.slice(0, at + 1).join("/")}/`);
	return STRICTEST.find((level) => rules.some((above) => config[level].includes(above)));
}

/** Lists a folder of the project for the picker. */
function listFolder(cwd: string, path: string, store: ConfigStore, guard: FileGuard): Folder {
	let entries: Dirent[];
	try {
		entries = readdirSync(path === "" ? cwd : join(cwd, path), { withFileTypes: true });
	} catch (error) {
		return { path, picks: [], more: 0, problem: `FileGuard cannot list this folder: ${messageOf(error)}` };
	}
	// Folders first, then files, each by name. Git's own folder is left out.
	const names = entries
		.filter((entry) => !(entry.isDirectory() && entry.name === ".git"))
		.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name, undefined, { numeric: true }));
	const picks = names.slice(0, PICK_LIMIT).map((entry): Pick => {
		const pick: Pick = { name: entry.name, kind: entry.isDirectory() ? "folder" : "file", rule: "" };
		pick.rule = ruleFor(path, pick);
		// A file is covered by its type, its path or a pattern; a folder by its own rule or a folder's above it.
		const level = pick.kind === "file" && pick.rule !== "" ? guard.treatmentOf(join(cwd, path, entry.name)) : folderTreatment(store.config, pick.rule);
		if (level !== undefined) pick.level = level;
		return pick;
	});
	const folder: Folder = { path, picks, more: names.length - picks.length };
	if (path !== "") folder.self = folderPick(store.config, `${path}/`);
	return folder;
}

/** A folder rule as an entry of the picker, named "this folder". */
function folderPick(config: FileGuardConfig, rule: string): Pick {
	const pick: Pick = { name: "this folder", kind: "folder", rule: normalizeEntry(rule) ?? "" };
	const level = folderTreatment(config, pick.rule);
	if (level !== undefined) pick.level = level;
	return pick;
}

/** A folder of the project as the picker names it: the project's own name, then the path. */
function shownFolder(cwd: string, path: string): string {
	const root = basename(cwd) || cwd;
	return path === "" ? `${root}/` : `${root}/${path}/`;
}

/** The entries of one page of the picker, and what choosing each one does. */
function pickerItems(folder: Folder): { items: ScreenItem[]; moves: Array<Move | undefined> } {
	const items: ScreenItem[] = [];
	const moves: Array<Move | undefined> = [];
	const add = (item: ScreenItem, move?: Move) => {
		items.push(item);
		moves.push(move);
	};
	if (folder.self) add(pickItem(folder.self, "Enter protects this folder: every file in it, at any depth."), folder.self.rule ? { file: folder.self.rule, level: folder.self.level } : undefined);
	if (folder.path !== "") {
		const above = dirname(folder.path);
		add({ icon: "↰", label: "..", help: ["The folder above."] }, { folder: above === "." ? "" : above });
	}
	for (const pick of folder.picks) add(pickItem(pick, pick.kind === "folder" ? "Enter opens the folder." : "Enter picks the file. You then choose how FileGuard treats it."), moveFor(folder, pick));
	if (folder.more > 0) add({ icon: "…", label: `${folder.more} more are not shown`, help: ["Type the path instead, with Protect files…."] });
	if (items.length === 0) {
		add(folder.problem ? { icon: "!", label: "This folder cannot be read", help: [folder.problem] } : { icon: "i", label: "This folder is empty", help: ["Nothing to pick here. Esc goes back."] });
	}
	return { items, moves };
}

/** One entry of the picker as the panel shows it: its icon, how it is treated now, and what Enter does. */
function pickItem(pick: Pick, action: string): ScreenItem {
	const how = LEVELS.find(({ level }) => level === pick.level);
	const now = how ? (pick.kind === "folder" ? ` Its files ${how.they} now.` : ` It ${how.how} now.`) : "";
	return {
		icon: pick.kind === "folder" ? "▸" : "▯",
		label: pick.name,
		value: how?.how,
		state: how?.state,
		help: [pick.rule === "" ? "A rule cannot hold this name. Protect its folder instead." : `${action}${now}`],
	};
}

/** What choosing an entry of the picker does: a folder opens, a file or a folder rule protects. */
function moveFor(folder: Folder, pick: Pick): Move | undefined {
	if (pick.rule === "") return undefined;
	if (pick.kind === "file") return { file: pick.rule, level: pick.level };
	return { folder: folder.path === "" ? pick.name : `${folder.path}/${pick.name}` };
}

/** The picker as dialogs: a list per folder. Choosing a folder opens it; choosing a file asks how it is treated. */
async function browseFiles(store: ConfigStore, guard: FileGuard, host: CommandHost, changes: Changes): Promise<void> {
	let path = "";
	for (;;) {
		const { items, moves } = pickerItems(listFolder(host.cwd, path, store, guard));
		const labels = items.map(({ icon, label, value }) => `${icon} ${label}${value ? `  (${value})` : ""}`);
		const picked = await host.select(`In ${shownFolder(host.cwd, path)}:`, [...labels, MENU.back]);
		if (picked === undefined || picked === MENU.back) return;
		const move = moves[labels.indexOf(picked)];
		if (move?.file !== undefined) {
			await chooseTreatment(store, host, [move.file], changes, move.level);
			return;
		}
		if (move?.folder !== undefined) path = move.folder;
	}
}

/** The rules there are, each saying how it treats its files; one of them can be dropped. */
async function stopProtecting(store: ConfigStore, host: CommandHost, changes: Changes): Promise<void> {
	const rules = LEVELS.flatMap(({ level, how }) => store.config[level].map((entry) => ({ entry, label: `${entry}  (${how})` })));
	const picked = await host.select("Stop protecting which files?", [...rules.map(({ label }) => label), MENU.back]);
	const rule = rules.find(({ label }) => label === picked);
	if (rule) host.notify(changes.unprotect([rule.entry]));
}

/** The menu as Pi's dialogs: one question at a time, each in place of the input box. */
async function menu(store: ConfigStore, guard: FileGuard, host: CommandHost, changes: Changes, scope: ConfigScope): Promise<void> {
	for (;;) {
		const entries = mainEntries(store, guard, scope);
		const choice = await host.select(menuTitle(store), entries.map(({ label }) => label));
		const act = entries.find(({ label }) => label === choice)?.act;
		if (act === undefined || act === "close") return;
		try {
			if (act === "protect") await protectFiles(store, host, changes);
			else if (act === "browse") await browseFiles(store, guard, host, changes);
			else if (act === "unprotect") await stopProtecting(store, host, changes);
			else if (act === "allow") {
				const answer = await host.input("Never ask about which file or folder?", "data/public/**");
				if (answer?.trim()) host.notify(changes.allow(answer.trim()));
			} else if (act === "unallow") {
				const picked = await host.select("Ask again about which file or folder?", [...store.config.allow, MENU.back]);
				if (picked !== undefined && picked !== MENU.back) host.notify(changes.unallow(picked));
			} else if (act === "forget") host.notify(changes.forget());
			else if (act === "behaviour") await behaviourMenu(store, host, changes);
			else if (act === "toggle") host.notify(changes.set("enabled", !store.config.enabled));
		} catch (error) {
			host.notify(`FileGuard could not save the settings: ${messageOf(error)}`, "error");
		}
	}
}

/** How the panel menu ended: the user left it, or the terminal is too small for it. */
export type MenuOutcome = "left" | "too-small";

/** The three lists, as the boxes above the entries of the first page. */
function protectionCards(store: ConfigStore): ScreenCard[] {
	const config = store.config;
	return [
		{ title: "ASK FIRST", ink: "accent", entries: config.ask, empty: "(none)" },
		{ title: "ALWAYS BLOCK", ink: "error", entries: config.deny, empty: "(none)" },
		{ title: "ONLY NOTIFY", ink: "warning", entries: config.notify, empty: "(none)" },
	];
}

/** The settings for the panel: each with its value, and what the panel says about it. */
function behaviourItems(config: FileGuardConfig): ScreenItem[] {
	return BEHAVIOUR.map((item) => ({ icon: item.icon, label: item.name, value: item.short(config), state: item.state(config), help: [item.help] }));
}

/**
 * The menu as the big panel, in a terminal. Each page is drawn by screen.ts. Typing stays in Pi's
 * own input box, so the panel closes for it and opens again after.
 */
async function screenMenu(store: ConfigStore, guard: FileGuard, host: CommandHost, changes: Changes, scope: ConfigScope): Promise<MenuOutcome | undefined> {
	// The caller saw to it that there is something to draw on.
	const screen = host.screen as NonNullable<CommandHost["screen"]>;
	let pointer = 0;
	let note: { text: string; kind: NoteKind } | undefined;
	/** Shows one page; the result is undefined when Pi gave nothing to draw on after all. */
	const show = (page: Omit<ScreenPage, "on" | "note">) => screen({ on: store.config.enabled, note, ...page }, page.index ?? 0);
	/** Makes one change, and keeps what to say about it on the next page. */
	const apply = (change: () => string) => {
		try {
			note = { text: change(), kind: "success" };
		} catch (error) {
			note = { text: `Could not save the settings: ${messageOf(error)}`, kind: "error" };
		}
	};
	/** Asks how files are treated, on the page of the three choices, and protects them that way. */
	const protectWith = async (files: string[], covered?: ProtectionKey): Promise<void> => {
		const { question, current } = treatmentOf(store, files, covered);
		const picked = await show({
			heading: "Protect files",
			question,
			items: LEVELS.map(({ level, choice, icon, help, state }) => ({ icon, label: choice, help: [help], now: level === current, state })),
			index: Math.max(0, LEVELS.findIndex(({ level }) => level === current)),
		});
		const chosen = picked?.kind === "pick" ? LEVELS[picked.index] : undefined;
		if (chosen) apply(() => changes.protect(files, chosen.level));
	};
	for (;;) {
		const entries = mainEntries(store, guard, scope);
		const main = await show({
			heading: "FileGuard",
			cards: protectionCards(store),
			items: entries.map(({ icon, label, help }) => ({ icon, label, help: [help] })),
			index: pointer,
			esc: "close",
		});
		if (main?.kind === "too-small") return "too-small";
		// Undefined is what Pi answers where there is nothing to draw on; the dialogs take over there.
		if (main?.kind !== "pick") return main === undefined ? undefined : "left";
		pointer = main.index;
		const act = entries[main.index]?.act;
		note = undefined;
		if (act === "close") return "left";
		if (act === "protect") {
			const answer = await host.input("Which files should FileGuard protect?", "pdf parquet private/");
			if (answer === undefined) continue;
			const files = parseEntries(answer.split(/[\s,]+/));
			if (files.length === 0) {
				if (answer.trim() !== "") note = { text: "Give a file type (pdf), a folder (private/) or a name pattern (**/*secret*).", kind: "warning" };
				continue;
			}
			await protectWith(files);
		} else if (act === "browse") {
			// The picker: one page per folder. Enter opens a folder, picks a file, or goes up.
			let path = "";
			for (;;) {
				const { items, moves } = pickerItems(listFolder(host.cwd, path, store, guard));
				const page = await show({ heading: "Pick a file or folder", question: `In ${shownFolder(host.cwd, path)}:`, items });
				if (page?.kind !== "pick") break;
				const move = moves[page.index];
				if (move?.file !== undefined) {
					await protectWith([move.file], move.level);
					break;
				}
				if (move?.folder !== undefined) path = move.folder;
			}
		} else if (act === "unprotect") {
				const rules = LEVELS.flatMap(({ level, how, icon, state, help }) => store.config[level].map((entry) => ({ entry, item: { icon, label: entry, value: how, state, help: [help] } })));
			const picked = await show({ heading: "Stop protecting files", question: "Enter drops the rule:", items: rules.map(({ item }) => item) });
			const rule = picked?.kind === "pick" ? rules[picked.index] : undefined;
			if (rule) apply(() => changes.unprotect([rule.entry]));
		} else if (act === "allow") {
			const answer = await host.input("Never ask about which file or folder?", "data/public/**");
			if (answer?.trim()) apply(() => changes.allow(answer.trim()));
		} else if (act === "unallow") {
			const patterns = [...store.config.allow];
			const picked = await show({ heading: "Ask again about a file or folder", question: "Enter removes the exception:", items: patterns.map((pattern) => ({ icon: "✓", label: pattern })) });
			const pattern = picked?.kind === "pick" ? patterns[picked.index] : undefined;
			if (pattern !== undefined) apply(() => changes.unallow(pattern));
		} else if (act === "forget") {
			apply(() => changes.forget());
		} else if (act === "toggle") {
			apply(() => changes.set("enabled", !store.config.enabled));
		} else if (act === "behaviour") {
			let at = 0;
			for (;;) {
				const config = store.config;
				const page = await show({ heading: "How FileGuard behaves", items: behaviourItems(config), index: at });
				if (page?.kind !== "pick") break;
				const item = BEHAVIOUR[page.index];
				if (!item) break;
				at = page.index;
				const current = config[item.key];
				// The current value is the filled dot; the others are empty ones.
				const picked = await show({
					heading: item.name,
					question: item.question,
					items: item.answers.map(({ value, label, help }) => ({ icon: value === current ? "●" : "○", label, help: [help], state: value === current ? "on" : "off" })),
					index: Math.max(0, item.answers.findIndex(({ value }) => value === current)),
				});
				const answer = picked?.kind === "pick" ? item.answers[picked.index] : undefined;
				if (answer) apply(() => changes.set(item.key, answer.value));
			}
		}
	}
}

/**
 * A setting of the behaviour page: its name, its icon, what the panel says about it, the question
 * asked when it is chosen, and the answers.
 */
interface Behaviour {
	key: SwitchKey;
	icon: string;
	name: string;
	help: string;
	/** The current value in words. */
	value: (config: FileGuardConfig) => string;
	/** The current value in a few words, for the column of values in the panel. */
	short: (config: FileGuardConfig) => string;
	/** How good the value is, for its colour in the panel. */
	state: (config: FileGuardConfig) => State;
	question: string;
	/** The possible values, each with a line in the panel that says what it means. */
	answers: Array<{ value: FileGuardConfig[SwitchKey]; label: string; help: string }>;
}

/** The line of a setting in the dialogs: its name, then its value. */
const lineOf = (item: Behaviour, config: FileGuardConfig): string => `${item.name}: ${item.value(config)}`;

const ON = (help: string) => ({ value: true, label: "On", help });
const OFF = (help: string) => ({ value: false, label: "Off", help });
const HOW_SHELL: Record<ShellLevel, string> = { all: "every protected file named is checked", code: "only the code they run is checked", off: "not checked" };
const SHORT_SHELL: Record<ShellLevel, string> = { all: "every command", code: "only code", off: "none" };
const SHORT_RUNTIME: Record<RuntimeNamesLevel, string> = { notify: "tell me", ask: "ask me first", block: "block it", off: "do nothing" };
const HOW_RUNTIME: Record<RuntimeNamesLevel, string> = { notify: "tells me first", ask: "asks me first", block: "blocks it", off: "not checked" };

/** The settings of the behaviour page, most useful first. */
const BEHAVIOUR: Behaviour[] = [
	{
		key: "overwrites",
		icon: "✎",
		name: "Overwriting protected files",
		help: "Before Pi replaces a protected file that is already there, with its write and edit tools, a command, or code it runs. A new file is not asked about.",
		value: (config) => (config.overwrites ? "ask me first" : "only always-block files are stopped"),
		short: (config) => (config.overwrites ? "ask me first" : "not checked"),
		state: (config) => (config.overwrites ? "on" : "off"),
		question: "Before Pi overwrites a protected file that is already there:",
		answers: [
			{ value: true, label: "Ask me first", help: "A prompt appears before Pi replaces the file, with its tools, a command or code it runs." },
			{ value: false, label: "Let it through without asking", help: "Only a file set to always block is still protected from being overwritten." },
		],
	},
	{
		key: "directReads",
		icon: "/",
		name: "Pi's own read and search tools",
		help: "Pi's read tool and its search. Off: only the code Pi writes and the commands it runs are checked.",
		value: (config) => (config.directReads ? "ask me first" : "are not checked"),
		short: (config) => (config.directReads ? "ask me first" : "not checked"),
		state: (config) => (config.directReads ? "on" : "off"),
		question: "Before Pi's own read and search tools open a protected file:",
		answers: [
			{ value: true, label: "Ask me first", help: "A prompt appears before Pi's read tool or its search opens the file." },
			{ value: false, label: "Let it through without asking", help: "Only the code Pi writes and the commands it runs are checked." },
		],
	},
	{
		key: "shell",
		icon: ">",
		name: "Shell commands",
		help: "Every command: any command that names a protected file asks, even to copy it. Only code: scripts and inline code are checked.",
		value: (config) => HOW_SHELL[config.shell],
		short: (config) => SHORT_SHELL[config.shell],
		state: (config) => (config.shell === "off" ? "off" : "on"),
		question: "Which shell commands should be checked for protected files?",
		answers: [
			{ value: "all", label: "Every command that names a protected file, even to copy it", help: "Asks for any command that names a protected file: a copy, an archive, a script." },
			{ value: "code", label: "Only commands that run code, such as python script.py", help: "Scripts and inline code are read first. Other commands run without a check." },
			{ value: "off", label: "None", help: "Shell commands run without a check." },
		],
	},
	{
		key: "runtimeNames",
		icon: "*",
		name: "Code that builds file names at run time",
		help: "Code can read files whose names it only knows while it runs, for example from a variable or a folder listing. FileGuard cannot tell which file that is.",
		value: (config) => HOW_RUNTIME[config.runtimeNames],
		short: (config) => SHORT_RUNTIME[config.runtimeNames],
		state: (config) => (config.runtimeNames === "off" ? "off" : config.runtimeNames === "notify" ? "warn" : "on"),
		question: "Code can read files whose names it builds while it runs, for example\nfrom a variable. What should happen then?",
		answers: [
			{ value: "notify", label: "Tell me, and let it go ahead", help: "You are told that the code may have read a protected file, and it runs." },
			{ value: "ask", label: "Ask me first", help: "A prompt appears before the code runs. Pi waits for your answer." },
			{ value: "block", label: "Block it", help: "The command is cancelled, and Pi is told why." },
			{ value: "off", label: "Do nothing", help: "Such code runs without a check." },
		],
	},
	{
		key: "followImports",
		icon: "↳",
		name: "Files imported by a script",
		help: "When a command runs a script, FileGuard also reads the local files that script imports.",
		value: (config) => (config.followImports === 0 ? "not checked" : `checked ${config.followImports} level${config.followImports === 1 ? "" : "s"} deep`),
		short: (config) => (config.followImports === 0 ? "not checked" : `${config.followImports} level${config.followImports === 1 ? "" : "s"} deep`),
		state: (config) => (config.followImports === 0 ? "off" : "on"),
		question: "How far should FileGuard follow the files a script imports?",
		answers: [0, 1, 2, 3, 4, 5].map((levels) => ({
			value: levels,
			label: levels === 0 ? "Not at all" : `${levels} level${levels === 1 ? "" : "s"} deep`,
			help: levels === 0 ? "Only the script itself is read. The files it imports are not." : `The script, then the local files it imports${levels === 1 ? " directly" : `, ${levels} levels down`}.`,
		})),
	},
	{
		key: "noUi",
		icon: "□",
		name: "When Pi has no window to ask in",
		help: "For example pi --print or a script: nobody can answer a prompt there.",
		value: (config) => (config.noUi === "block" ? "blocks the call" : "lets it go ahead"),
		short: (config) => (config.noUi === "block" ? "block the call" : "let it go ahead"),
		state: (config) => (config.noUi === "block" ? "on" : "off"),
		question: "When Pi has no window to ask in (for example pi --print):",
		answers: [
			{ value: "block", label: "Block the call", help: "Nothing runs that might read a protected file while nobody can answer." },
			{ value: "allow", label: "Let it go ahead", help: "The call runs. You are not asked." },
		],
	},
	{
		key: "bell",
		icon: "♪",
		name: "Terminal bell when a prompt appears",
		help: "So you notice a prompt when Pi is in the background.",
		value: (config) => (config.bell ? "on" : "off"),
		short: (config) => (config.bell ? "on" : "off"),
		state: (config) => (config.bell ? "on" : "off"),
		question: "Ring the terminal bell when a prompt appears?",
		answers: [ON("The terminal rings, so you notice a prompt when Pi is in the background."), OFF("No bell.")],
	},
	{
		key: "desktop",
		icon: "!",
		name: "Desktop notification when a prompt appears",
		help: "A notification from the system, in addition to the bell.",
		value: (config) => (config.desktop ? "on" : "off"),
		short: (config) => (config.desktop ? "on" : "off"),
		state: (config) => (config.desktop ? "on" : "off"),
		question: "Also send a desktop notification when a prompt appears?",
		answers: [ON("A notification from the system, in addition to the bell."), OFF("No desktop notification.")],
	},
];

/** The behaviour page as a dialog: each line shows its current value, and choosing it opens its possible values. */
async function behaviourMenu(store: ConfigStore, host: CommandHost, changes: Changes): Promise<void> {
	for (;;) {
		const config = store.config;
		const choice = await host.select("How should FileGuard behave? Choose a line to change it.", [...BEHAVIOUR.map((item) => lineOf(item, config)), MENU.back]);
		if (choice === undefined || choice === MENU.back) return;
		const item = BEHAVIOUR.find((candidate) => lineOf(candidate, config) === choice);
		if (!item) return;
		try {
			const value = await choose(host, item.question, item.answers, config[item.key]);
			if (value !== undefined) host.notify(changes.set(item.key, value));
		} catch (error) {
			host.notify(`FileGuard could not save the settings: ${messageOf(error)}`, "error");
		}
	}
}
