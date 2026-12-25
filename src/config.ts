/**
 * FileGuard settings.
 *
 * Two files can contribute settings: the user's `<agent-dir>/fileguard.json` and, in a trusted
 * project, `<cwd>/.pi/fileguard.json`. A project file can only add protection: its entries are
 * added to the user's lists, its `allow` entries are ignored, and the stricter switch wins
 * (see `mergeConfig`).
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type ShellLevel = "off" | "code" | "all";
export type NoUiBehavior = "block" | "allow";
/**
 * What to do when code reads files whose names it builds at run time. Such a read cannot be
 * checked, because no file can be named for it.
 */
export type RuntimeNamesLevel = "off" | "notify" | "ask" | "block";
/**
 * How `/fileguard` on its own appears in a terminal: as full screens drawn over the terminal, or
 * as Pi's own dialogs. Elsewhere (a client driving Pi, a run without a window) the dialogs are used.
 */
export type MenuStyle = "screen" | "dialogs";
export type ConfigScope = "user" | "project";
export type ListKey = "ask" | "notify" | "deny" | "allow" | "codeExtensions";
/** The lists of protected files: each entry is a file type or a path rule. */
export type ProtectionKey = "ask" | "notify" | "deny";

export interface FileGuardConfig {
	/** Master switch. */
	enabled: boolean;
	/** Files that need the user's permission before they are read: file types or path rules. */
	ask: string[];
	/** Files that are only reported with a notification: file types or path rules. */
	notify: string[];
	/** Files that are never read: file types or path rules. */
	deny: string[];
	/** Glob patterns for paths that never prompt. Relative patterns resolve from the working directory. */
	allow: string[];
	/** Also ask before `read` or `grep` open a protected file directly. */
	directReads: boolean;
	/**
	 * Also ask before a protected file that is there is overwritten, whether by `write` or `edit`,
	 * by a command, or by code Pi runs. A file that is not there yet is new and is not asked about.
	 */
	overwrites: boolean;
	/** What to do when code reads files whose names it builds at run time. */
	runtimeNames: RuntimeNamesLevel;
	/** How much of a shell command to inspect: nothing, inline code and scripts, or every reference. */
	shell: ShellLevel;
	/** How many levels of local imports to scan when a command runs a script (0 disables). */
	followImports: number;
	/** File extensions whose content is scanned when written or edited. */
	codeExtensions: string[];
	/** What to do when Pi has no UI to ask with (print and JSON modes). */
	noUi: NoUiBehavior;
	/** Ring the terminal bell when a prompt appears. */
	bell: boolean;
	/** Try a desktop notification when a prompt appears. */
	desktop: boolean;
	/** How the `/fileguard` menu appears in a terminal. */
	menu: MenuStyle;
}

/** The validated contents of a config file. Every field is optional there. */
export type RawConfig = Partial<FileGuardConfig>;

export const CONFIG_FILENAME = "fileguard.json";

/** Protected out of the box: the kinds of file people keep real data in. */
export const DEFAULT_ASK_EXTENSIONS = ["csv", "tsv", "xlsx", "xlsm", "xls", "docx", "doc"];

/** Files whose content counts as code when Pi writes or edits them. */
export const DEFAULT_CODE_EXTENSIONS = [
	// scripting
	"py", "pyw", "pyi", "ipynb", "r", "rmd", "qmd", "jl", "rb", "pl", "php", "lua", "tcl", "sas", "do",
	// shell
	"sh", "bash", "zsh", "ksh", "fish", "ps1", "psm1", "psd1", "bat", "cmd",
	// JavaScript family
	"js", "mjs", "cjs", "ts", "mts", "cts", "jsx", "tsx", "vue", "svelte",
	// compiled languages
	"c", "h", "cc", "cpp", "cxx", "hpp", "java", "kt", "kts", "scala", "groovy", "go", "rs", "cs", "swift",
	"m", "mm", "dart", "zig", "nim",
	// queries and configuration that name input files
	"sql", "yaml", "yml", "toml", "ini", "cfg", "conf", "properties",
];

export const DEFAULT_CONFIG: FileGuardConfig = {
	enabled: true,
	ask: DEFAULT_ASK_EXTENSIONS,
	notify: [],
	deny: [],
	allow: [],
	directReads: true,
	overwrites: true,
	runtimeNames: "notify",
	shell: "all",
	followImports: 1,
	codeExtensions: DEFAULT_CODE_EXTENSIONS,
	noUi: "block",
	bell: true,
	desktop: false,
	menu: "screen",
};

const SHELL_RANK: Record<ShellLevel, number> = { off: 0, code: 1, all: 2 };
const RUNTIME_NAMES_RANK: Record<RuntimeNamesLevel, number> = { off: 0, notify: 1, ask: 2, block: 3 };
const MAX_FOLLOW_IMPORTS = 5;

/** Accepts `csv`, `.csv`, `*.csv` and any case; returns undefined for anything that is not an extension. */
export function normalizeExt(value: string): string | undefined {
	const cleaned = value.trim().toLowerCase().replace(/^\*?\.?/, "").replace(/^\./, "");
	return /^[a-z0-9][a-z0-9._-]*$/.test(cleaned) ? cleaned : undefined;
}

/**
 * One entry of the lists of protected files: a file type (`csv`, `.CSV`, `*.csv`) or a path rule
 * relative to the working directory, such as `private/`, `data/*.csv`,
 * `config/credentials.json` or `~/Private/`. A folder is written with a slash.
 * Returns undefined for anything else.
 */
export function normalizeEntry(value: string): string | undefined {
	const type = normalizeExt(value);
	if (type !== undefined) return type;
	const rule = value.trim().replace(/\\/g, "/");
	const bare = rule.replace(/^(?:\.\/)+/, "");
	// The leading `./` is dropped, unless only a bare name would be left: that reads as a file type,
	// and `./credentials` names the file `credentials` in the working directory.
	const kept = isPathRule(bare) ? bare : rule;
	return /^[\w@:+.\-*\/?\[\]{}!~]+$/.test(kept) ? kept : undefined;
}

/** Whether an entry of a protected-files list is a path rule rather than a file type. */
export function isPathRule(entry: string): boolean {
	return /[/\\*?[{]/.test(entry) || entry === "~" || entry.startsWith("~/");
}

/** The protected extension of a path (`a.CSV.gz` matches `gz` and `csv.gz`), or undefined. */
export function protectedExtOf(path: string, exts: readonly string[]): string | undefined {
	const lower = path.toLowerCase();
	let best: string | undefined;
	for (const ext of exts) {
		if (lower.endsWith(`.${ext}`) && (best === undefined || ext.length > best.length)) best = ext;
	}
	return best;
}

/** Splits a list entry written in Pi's `defaultTools` style: `csv`, `+csv` or `-csv`. */
function splitEntry(entry: string): { op: "" | "+" | "-"; body: string } {
	const match = /^([+-])(.+)$/.exec(entry);
	return match ? { op: match[1] as "+" | "-", body: match[2] } : { op: "", body: entry };
}

/**
 * Resolves one list. In a user file, plain entries replace the inherited list and `+`/`-` entries
 * then change it. A project file may only add, so its plain and `+` entries are added and its `-`
 * entries are reported instead of applied.
 */
function resolveList(
	key: ListKey,
	defaults: string[],
	user: string[] | undefined,
	project: string[] | undefined,
	projectLabel: string,
	problems: string[],
): string[] {
	let list = defaults;
	if (user !== undefined) {
		if (user.length === 0) list = [];
		else {
			const plain = user.filter((entry) => splitEntry(entry).op === "").map((entry) => splitEntry(entry).body);
			if (plain.length > 0) list = [...new Set(plain)];
		}
		for (const entry of user) {
			const { op, body } = splitEntry(entry);
			if (op === "+" && !list.includes(body)) list = [...list, body];
			if (op === "-") list = list.filter((item) => item !== body);
		}
	}
	if (project !== undefined) {
		for (const entry of project) {
			const { op, body } = splitEntry(entry);
			if (op === "-") {
				problems.push(`${projectLabel}: "-${body}" in "${key}" is ignored, because a project file can only add to it`);
			} else if (!list.includes(body)) {
				list = [...list, body];
			}
		}
	}
	return list;
}

export interface MergeResult {
	config: FileGuardConfig;
	problems: string[];
}

/** Combines the user and project settings into the effective configuration. */
export function mergeConfig(user: RawConfig = {}, project: RawConfig = {}, projectLabel = ".pi/" + CONFIG_FILENAME): MergeResult {
	const problems: string[] = [];
	// A project cannot turn prompts off, so its never-ask paths are reported instead of applied.
	for (const entry of project.allow ?? []) {
		problems.push(`${projectLabel}: "${entry}" in "allow" is ignored, because a project file cannot turn prompts off`);
	}
	const userShell = user.shell ?? "all";
	const projectShell = project.shell ?? "off";
	const userRuntime = user.runtimeNames ?? "notify";
	const projectRuntime = project.runtimeNames ?? "off";
	return {
		problems,
		config: {
			enabled: (user.enabled ?? true) && (project.enabled ?? true),
			ask: resolveList("ask", DEFAULT_ASK_EXTENSIONS, user.ask, project.ask, projectLabel, problems),
			notify: resolveList("notify", [], user.notify, project.notify, projectLabel, problems),
			deny: resolveList("deny", [], user.deny, project.deny, projectLabel, problems),
			allow: resolveList("allow", [], user.allow, undefined, projectLabel, problems),
			codeExtensions: resolveList("codeExtensions", DEFAULT_CODE_EXTENSIONS, user.codeExtensions, project.codeExtensions, projectLabel, problems),
			directReads: (user.directReads ?? true) || (project.directReads ?? false),
			overwrites: (user.overwrites ?? true) || (project.overwrites ?? false),
			runtimeNames: RUNTIME_NAMES_RANK[userRuntime] >= RUNTIME_NAMES_RANK[projectRuntime] ? userRuntime : projectRuntime,
			shell: SHELL_RANK[userShell] >= SHELL_RANK[projectShell] ? userShell : projectShell,
			followImports: Math.max(user.followImports ?? 1, project.followImports ?? 0),
			noUi: user.noUi === "block" || project.noUi === "block" ? "block" : (user.noUi ?? "block"),
			bell: (user.bell ?? true) || (project.bell ?? false),
			desktop: (user.desktop ?? false) || (project.desktop ?? false),
			// How the menu looks is the user's own choice; a project does not decide it.
			menu: user.menu ?? "screen",
		},
	};
}

export interface ParsedConfig {
	raw: RawConfig;
	/** The JSON object as it was read, so that keys this extension does not know survive a rewrite. */
	source: Record<string, unknown>;
	problems: string[];
}

/** Validates the contents of a config file. Invalid fields are reported and left out. */
export function parseConfig(value: unknown, label = CONFIG_FILENAME): ParsedConfig {
	const raw: Record<string, unknown> = {};
	const problems: string[] = [];
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		return { raw: {}, source: {}, problems: [`${label}: expected a JSON object`] };
	}
	const source = value as Record<string, unknown>;

	const readBool = (key: "enabled" | "directReads" | "overwrites" | "bell" | "desktop") => {
		const v = source[key];
		if (v === undefined) return;
		if (typeof v === "boolean") raw[key] = v;
		else problems.push(`${label}: "${key}" must be true or false`);
	};
	const readEnum = (key: "shell" | "noUi" | "runtimeNames" | "menu", allowed: readonly string[]) => {
		const v = source[key];
		if (v === undefined) return;
		if (typeof v === "string" && allowed.includes(v)) raw[key] = v;
		else problems.push(`${label}: "${key}" must be one of ${allowed.join(", ")}`);
	};
	const readList = (key: ListKey, normalize: (entry: string) => string | undefined) => {
		const v = source[key];
		if (v === undefined) return;
		if (!Array.isArray(v) || v.some((item) => typeof item !== "string")) {
			problems.push(`${label}: "${key}" must be an array of strings`);
			return;
		}
		const out: string[] = [];
		for (const item of v as string[]) {
			const { op, body } = splitEntry(item.trim());
			const normalized = normalize(body);
			if (normalized === undefined || normalized === "") problems.push(`${label}: ignoring "${key}" entry "${item}"`);
			else out.push(op + normalized);
		}
		raw[key] = out;
	};

	readBool("enabled");
	readBool("directReads");
	readBool("overwrites");
	readBool("bell");
	readBool("desktop");
	readEnum("shell", ["off", "code", "all"]);
	readEnum("noUi", ["block", "allow"]);
	readEnum("runtimeNames", ["off", "notify", "ask", "block"]);
	readEnum("menu", ["screen", "dialogs"]);
	readList("ask", normalizeEntry);
	readList("notify", normalizeEntry);
	readList("deny", normalizeEntry);
	readList("allow", (entry) => entry.trim());
	readList("codeExtensions", normalizeExt);
	const imports = source.followImports;
	if (imports !== undefined) {
		if (typeof imports === "number" && Number.isInteger(imports) && imports >= 0 && imports <= MAX_FOLLOW_IMPORTS) raw.followImports = imports;
		else problems.push(`${label}: "followImports" must be an integer from 0 to ${MAX_FOLLOW_IMPORTS}`);
	}
	return { raw: raw as RawConfig, source, problems };
}

/** Reads and validates a config file. A missing file is not a problem. */
export function readConfigFile(file: string): ParsedConfig {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch {
		return { raw: {}, source: {}, problems: [] };
	}
	try {
		return parseConfig(JSON.parse(text), file);
	} catch (error) {
		return {
			raw: {},
			source: {},
			problems: [`${file}: not valid JSON (${error instanceof Error ? error.message : String(error)})`],
		};
	}
}

/** Writes a config file, keeping keys this extension does not know about. */
export function writeConfigFile(file: string, raw: RawConfig, source: Record<string, unknown> = {}): void {
	const merged: Record<string, unknown> = { ...source };
	for (const [key, value] of Object.entries(raw)) merged[key] = value;
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, JSON.stringify(merged, null, 2) + "\n", "utf8");
}

/** Owns the two config files and the effective configuration derived from them. */
export class ConfigStore {
	readonly userFile: string;
	readonly projectFile: string | undefined;
	private userValue: Record<string, unknown> = {};
	private projectValue: Record<string, unknown> = {};
	private userRaw: RawConfig = {};
	private projectRaw: RawConfig = {};
	private merged: FileGuardConfig = DEFAULT_CONFIG;

	/** Problems found in the config files. */
	problems: string[] = [];

	constructor(userFile: string, projectFile?: string) {
		this.userFile = userFile;
		this.projectFile = projectFile;
	}

	/** The user's settings as validated from the file. */
	get user(): RawConfig {
		return this.userRaw;
	}

	/** The project's settings as validated from the file. */
	get project(): RawConfig {
		return this.projectRaw;
	}

	/** The effective settings. */
	get config(): FileGuardConfig {
		return this.merged;
	}

	load(): void {
		const user = readConfigFile(this.userFile);
		this.userValue = user.source;
		this.userRaw = user.raw;

		let project: ParsedConfig = { raw: {}, source: {}, problems: [] };
		if (this.projectFile) project = readConfigFile(this.projectFile);
		this.projectValue = project.source;
		this.projectRaw = project.raw;

		const projectLabel = this.projectFile ?? ".pi/" + CONFIG_FILENAME;
		const merged = mergeConfig(this.userRaw, this.projectRaw, projectLabel);
		this.merged = merged.config;
		// `PI_FILEGUARD=off` pauses the guard for one run, for scripted use without a window to ask in.
		if (process.env.PI_FILEGUARD === "off") this.merged = { ...this.merged, enabled: false };
		this.problems = [...user.problems, ...project.problems, ...merged.problems];
	}

	/** The entries of one list as one scope defines them, which is what editing that scope rewrites. */
	listFor(scope: ConfigScope, key: ListKey): string[] {
		const raw = scope === "user" ? this.userRaw : this.projectRaw;
		const inherited = scope === "user" ? DEFAULT_CONFIG[key] : [];
		return resolveList(key, inherited, raw[key], undefined, "", []);
	}

	/** Replaces one list in one scope with an explicit list. */
	setList(scope: ConfigScope, key: ListKey, values: string[]): void {
		const raw = scope === "user" ? this.userRaw : this.projectRaw;
		raw[key] = [...new Set(values)];
	}

	/** Sets a single setting in one scope. */
	setValue<K extends "enabled" | "directReads" | "overwrites" | "bell" | "desktop" | "shell" | "noUi" | "followImports" | "runtimeNames" | "menu">(
		scope: ConfigScope,
		key: K,
		value: FileGuardConfig[K],
	): void {
		const raw = scope === "user" ? this.userRaw : this.projectRaw;
		raw[key] = value;
	}

	/** Writes one scope back to disk and reloads. */
	save(scope: ConfigScope): void {
		if (scope === "user") writeConfigFile(this.userFile, this.userRaw, this.userValue);
		else {
			if (!this.projectFile) throw new Error("There is no project config file to write to.");
			writeConfigFile(this.projectFile, this.projectRaw, this.projectValue);
		}
		this.load();
	}
}
