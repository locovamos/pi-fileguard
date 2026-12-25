/**
 * Finds references to protected files in code and in shell commands.
 *
 * The scan is static: it looks for names that end in a protected extension. In programming
 * languages only quoted strings count, because a bare `data.csv` there is an attribute access; in
 * shell and config languages bare words count too. Comments, docstrings and names that are clearly
 * not read (written, logged, merely checked for existence) are left out. A name that a program
 * assembles at run time, such as `"data" + "/" + name + ".csv"`, cannot be seen.
 *
 * When a path rule protects a folder, names of any type count too (`findReferences` with `paths`).
 *
 * A file whose name starts with the dot, as `.env` or `.gitignore`, is a name of its own, written
 * bare (`cat .env`, `open('.env')`) or in a folder (`config/.env`).
 *
 * The names a program assembles at run time are followed as far as reading goes in names.ts.
 */

export type ScanMode = "literals" | "tokens";
export type CommentStyle = "hash" | "slash" | "dash" | "rem";
/**
 * How a language writes functions, variables and interpolated strings, which decides how a name
 * built at run time can be followed (names.ts). `none` when they are not followed.
 */
export type Syntax = "python" | "braces" | "end" | "shell" | "powershell" | "batch" | "none";

/** How to read one language: what is a string, what is a comment, whether bare words count. */
export interface LanguageProfile {
	mode: ScanMode;
	syntax: Syntax;
	/** Python-style `"""..."""` and `'''...'''` strings, including docstrings. */
	tripleQuotes: boolean;
	/** Backticks delimit strings, as in JavaScript template literals. */
	backtickStrings: boolean;
	/** Escape character inside `"..."`; null when backslashes are literal there. */
	escapeDouble: string | null;
	/** Escape character inside `'...'`; null when backslashes are literal there. */
	escapeSingle: string | null;
	/** A doubled quote inside a string stands for one quote, as in SQL. */
	doubledQuotes: boolean;
	lineComments: readonly CommentStyle[];
	blockComments: ReadonlyArray<readonly [string, string]>;
}

export interface RefHit {
	/** The name as written, for example `../data/sales.csv`, `private/credentials` or `*.xlsx`. */
	ref: string;
	/** The type the name ends with, in lower case; empty for a name without one. */
	ext: string;
	/** Offset of the reference in the scanned text. */
	index: number;
	/**
	 * The name is a dot and more with no folder before it, as `.env`. A sentence can mention a file
	 * type in the same shape, as in `upload .csv files`, so the guard counts it only when the file is there.
	 */
	lone?: boolean;
	/** The call writes the file instead of reading it: `to_csv("out.csv")`, `> out.csv`. Reported only when asked for. */
	write?: boolean;
}

export interface Span {
	kind: "text" | "string";
	/** For strings this is the range inside the quotes. */
	start: number;
	end: number;
}

function profile(overrides: Partial<LanguageProfile>): LanguageProfile {
	return {
		mode: "literals",
		syntax: "none",
		tripleQuotes: false,
		backtickStrings: false,
		escapeDouble: "\\",
		escapeSingle: "\\",
		doubledQuotes: false,
		lineComments: [],
		blockComments: [],
		...overrides,
	};
}

export const PROFILES = {
	/** Unknown languages: quoted strings only, no comment syntax. */
	generic: profile({}),
	/** `#` comments: Ruby, R, Julia, Perl and similar. */
	hash: profile({ syntax: "end", lineComments: ["hash"] }),
	/** Slash and C-style block comments: the C family. */
	slash: profile({ syntax: "braces", lineComments: ["slash"], blockComments: [["/*", "*/"]] }),
	python: profile({ syntax: "python", lineComments: ["hash"], tripleQuotes: true }),
	js: profile({ syntax: "braces", lineComments: ["slash"], blockComments: [["/*", "*/"]], backtickStrings: true }),
	/** Values are usually unquoted: YAML, TOML, INI. */
	config: profile({ mode: "tokens", escapeSingle: null, lineComments: ["hash"] }),
	shell: profile({ syntax: "shell", mode: "tokens", escapeSingle: null, lineComments: ["hash"] }),
	powershell: profile({
		syntax: "powershell",
		mode: "tokens",
		escapeDouble: "`",
		escapeSingle: "`",
		lineComments: ["hash"],
		blockComments: [["<#", "#>"]],
	}),
	batch: profile({ syntax: "batch", mode: "tokens", escapeDouble: null, escapeSingle: null, lineComments: ["rem"] }),
	sql: profile({ doubledQuotes: true, lineComments: ["dash"], blockComments: [["/*", "*/"]] }),
	lua: profile({ syntax: "end", lineComments: ["dash"], blockComments: [["--[[", "]]"]] }),
};

type ProfileName = keyof typeof PROFILES;

const FAMILY_BY_EXT: Record<string, ProfileName> = {
	py: "python", pyw: "python", pyi: "python", ipynb: "python",
	js: "js", mjs: "js", cjs: "js", ts: "js", mts: "js", cts: "js", jsx: "js", tsx: "js", vue: "js", svelte: "js",
	c: "slash", h: "slash", cc: "slash", cpp: "slash", cxx: "slash", hpp: "slash", java: "slash", kt: "slash",
	kts: "slash", scala: "slash", groovy: "slash", go: "slash", rs: "slash", cs: "slash", swift: "slash", m: "slash",
	mm: "slash", dart: "slash", zig: "slash", php: "slash", sas: "slash", do: "slash",
	r: "hash", rmd: "hash", qmd: "hash", jl: "hash", rb: "hash", pl: "hash", tcl: "hash", nim: "hash",
	yaml: "config", yml: "config", toml: "config", ini: "config", cfg: "config", conf: "config", properties: "config",
	sh: "shell", bash: "shell", zsh: "shell", ksh: "shell", fish: "shell",
	ps1: "powershell", psm1: "powershell", psd1: "powershell",
	bat: "batch", cmd: "batch",
	sql: "sql", lua: "lua",
};

/** The profile used for code whose language is unknown. */
export const FALLBACK_PROFILE: LanguageProfile = PROFILES.shell;

/** The lower-case extension of a file name without its dot; empty for dotfiles such as `.env`. */
export function codeExtOf(filePath: string): string {
	const base = filePath.split(/[\\/]/).pop() ?? filePath;
	const dot = base.lastIndexOf(".");
	return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

/** How to read a code file, or undefined when its extension is not one of the code extensions. */
export function profileForFile(filePath: string, codeExtensions: ReadonlySet<string>): LanguageProfile | undefined {
	const ext = codeExtOf(filePath);
	if (!codeExtensions.has(ext)) return undefined;
	return PROFILES[FAMILY_BY_EXT[ext] ?? "generic"];
}

/** How to read code that an interpreter runs, when the file's extension alone is not enough. */
export function profileForInterpreter(filePath: string, interpreter: string, codeExtensions: ReadonlySet<string>): LanguageProfile {
	const byExtension = profileForFile(filePath, codeExtensions);
	if (byExtension) return byExtension;
	if (/^(bash|sh|zsh|dash|ksh|fish|source|\.)$/.test(interpreter)) return PROFILES.shell;
	if (/^(pwsh|powershell)$/.test(interpreter)) return PROFILES.powershell;
	if (interpreter === "cmd") return PROFILES.batch;
	if (/^(python[\d.]*|pythonw|py)$/.test(interpreter)) return PROFILES.python;
	if (/^(node|bun|deno|tsx|ts-node)$/.test(interpreter)) return PROFILES.js;
	if (/^(r|rscript|ruby|perl|julia)$/.test(interpreter)) return PROFILES.hash;
	if (interpreter === "php") return PROFILES.slash;
	if (interpreter === "lua" || interpreter === "luajit") return PROFILES.lua;
	if (interpreter === "sql") return PROFILES.sql;
	return PROFILES.generic;
}

export function hasGlobChars(ref: string): boolean {
	return /[*?[{]/.test(ref);
}

export function isUrl(ref: string): boolean {
	return /^[a-z][a-z0-9+.-]*:\/\//i.test(ref);
}

/** 1-based line number of an offset. */
export function lineNumberAt(text: string, index: number): number {
	let line = 1;
	for (let i = text.indexOf("\n"); i >= 0 && i < index; i = text.indexOf("\n", i + 1)) line++;
	return line;
}

/*
 * Contexts that do not read the named file. The lists name only calls and commands that cannot
 * read a file in their string arguments; everything else counts as a read.
 */

const NON_READ_CALLS = new Set([
	// output and logging
	"print", "printf", "println", "puts", "echo", "say", "log", "logger", "info", "debug", "warn", "warning",
	"error", "critical", "fatal", "trace", "verbose", "notice", "alert", "prompt", "input", "raw_input",
	// raising and asserting
	"raise", "throw", "assert", "die", "panic", "abort",
	// existence and metadata checks
	"exists", "existssync", "isfile", "isdir", "is_file", "is_dir", "isabsolute", "stat", "lstat", "statsync",
	"lstatsync", "access", "accesssync", "getsize", "size", "basename", "dirname", "splitext", "abspath",
	"realpath", "normpath",
	// writers whose names do not already match the pattern below
	"file_put_contents", "create",
]);

/** Calls that write the file they name: their names match this or they are in WRITE_CALLS. */
const WRITE_CALL_PATTERN = /^(write|fwrite|createwrite|save|dump|sink|to_(csv|excel|json|parquet|sql|html|xml|stata|pickle|feather|orc|hdf|gbq|clipboard|latex|delta|ipc))|(writer|outputstream)$/;
const WRITE_CALLS = new Set(["file_put_contents", "create"]);
/** The calls of NON_READ_CALLS that do not write: they only mention a file. */
const MENTION_CALLS = new Set([...NON_READ_CALLS].filter((name) => !WRITE_CALLS.has(name)));
/** Calls whose names say that they only mention a file in a message or an error. */
const MENTION_CALL_PATTERN = /^print|(error|exception|warning)$/;

/** Shell commands that only print, or that write a file without showing it. */
export const NON_READ_COMMANDS = new Set([
	"echo", "printf", "print", "puts", "say", "write-host", "write-output", "write", "out-null", "out-default",
	"out-file", "set-content", "add-content", "export-csv", "export-excel", "export-clixml", "tee", "tee-object",
	// commands that only change or create folders
	"cd", "chdir", "mkdir", "rmdir", "pushd", "popd", "md", "rd", "set-location",
]);

/** The shell commands among them that write the file they name. */
export const WRITE_COMMANDS = new Set(["write", "out-file", "set-content", "add-content", "export-csv", "export-excel", "export-clixml", "tee", "tee-object"]);

/** Keys and flags that name an output: `output:`, `--out`, `save_path=`, `exportTo`. */
const OUTPUT_KEY = /^(out|o|dst|export|save|write|writ|dest|result|report|log)/i;

export function isOutputWord(word: string): boolean {
	return OUTPUT_KEY.test(word.replace(/^-+/, ""));
}

/** The word right before a string, with its separator: `key: `, `flag=`, `"--output", `. */
const WORD_BEFORE = /["']?(-{0,2}[A-Za-z_][\w-]*)["']?\s*(?:[:=]\s*|,\s*)$/;

/**
 * The name of the call whose parentheses are still open at the end of `before`, an empty string
 * when that parenthesis has no name, or undefined when no call is open.
 */
function enclosingCall(before: string): string | undefined {
	const start = Math.max(0, before.length - 400);
	let depth = 0;
	let i = before.length - 1;
	while (i >= start) {
		const c = before[i];
		if (c === '"' || c === "'" || c === "`") {
			let j = i - 1;
			while (j > start && before[j] !== c) j--;
			i = j - 1;
			continue;
		}
		if (c === ")") depth++;
		else if (c === "(") {
			if (depth === 0) {
				const name = /([A-Za-z_]\w*)\s*$/.exec(before.slice(Math.max(0, i - 80), i));
				return name ? name[1] : "";
			}
			depth--;
		}
		i--;
	}
	return undefined;
}

/** Whether a call writes the file it names: `to_csv("out.csv")`, `open(path, "w")`, `write_text`. */
export function isWriteCall(name: string, after: string): boolean {
	const lower = name.toLowerCase();
	if (WRITE_CALL_PATTERN.test(lower) || WRITE_CALLS.has(lower)) return true;
	// open(path, "w"): a file opened for writing is not read.
	const args = after.split(/[);\n]/)[0] ?? "";
	return lower === "open" && /["'][wax]b?\+?["']/.test(args);
}

/** Whether a call only mentions a file, as `print` and `os.path.exists` do. */
function isMentionCall(name: string): boolean {
	const lower = name.toLowerCase();
	return MENTION_CALL_PATTERN.test(lower) || MENTION_CALLS.has(lower);
}

export function isNonReadCall(name: string, after: string): boolean {
	return isWriteCall(name, after) || isMentionCall(name);
}

/** What a name is used for where it stands: read, written, or only mentioned. */
type Usage = "read" | "write" | "mention";

/** Whether a quoted string at `span` is used in a way that does not read the file. */
function usageOfString(text: string, span: Span, lineBefore: string): Usage {
	// The code before the opening quote of the string.
	const before = text.slice(Math.max(0, span.start - 401), span.start - 1);
	const call = enclosingCall(before);
	if (call !== undefined && call !== "") {
		if (isWriteCall(call, text.slice(span.end, span.end + 200))) return "write";
		if (isMentionCall(call)) return "mention";
	}
	const word = WORD_BEFORE.exec(before.slice(-80));
	if (word && isOutputWord(word[1])) return "write";
	// A `--output=path` string is itself an output.
	const assignment = /^(--?[A-Za-z][\w-]*)=/.exec(text.slice(span.start, span.end));
	if (assignment && isOutputWord(assignment[1])) return "write";
	return usageOfBare(lineBefore);
}

/** Whether a bare word after `lineBefore` is the file a redirection writes: `> out.csv`, `2>> log.csv`. */
function isRedirectTarget(lineBefore: string): boolean {
	return /(^|[^<>&\w])\d*>{1,2}\s*$/.test(lineBefore);
}

/** What a bare word after `lineBefore` is used for. */
function usageOfBare(lineBefore: string): Usage {
	if (isRedirectTarget(lineBefore)) return "write";
	const flag = /(?:^|\s)(--?[A-Za-z][\w-]*)(?:=|\s+)$/.exec(lineBefore);
	if (flag && isOutputWord(flag[1])) return "write";
	const cut = Math.max(lineBefore.lastIndexOf("|"), lineBefore.lastIndexOf(";"), lineBefore.lastIndexOf("&"), lineBefore.lastIndexOf("("));
	const command = /^[\s.\[$@{]*(?:&\s*)?([A-Za-z_][\w.-]*)/.exec(lineBefore.slice(cut + 1));
	if (command) {
		const name = command[1].toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/i, "");
		if (WRITE_COMMANDS.has(name)) return "write";
		if (NON_READ_COMMANDS.has(name)) return "mention";
	}
	const key = /^\s*["']?([A-Za-z_][\w.-]*)["']?\s*[:=]/.exec(lineBefore);
	return key !== null && isOutputWord(key[1]) ? "write" : "read";
}

function lineEnd(text: string, from: number): number {
	const i = text.indexOf("\n", from);
	return i < 0 ? text.length : i;
}

function atLineStart(text: string, index: number): boolean {
	let i = index;
	while (i > 0 && (text[i - 1] === " " || text[i - 1] === "\t")) i--;
	return i === 0 || text[i - 1] === "\n";
}

/** The start of the line that contains `index`. */
function lineStartOf(text: string, index: number): number {
	const i = text.lastIndexOf("\n", index - 1);
	return i < 0 ? 0 : i + 1;
}

/**
 * Whether a string at `index` is the first statement of a block, which makes it a docstring.
 * Docstrings describe files without reading them, so they are not scanned.
 */
function atDocstringPosition(text: string, index: number): boolean {
	let i = index;
	while (i > 0 && /\s/.test(text[i - 1])) i--;
	return i === 0 || text[i - 1] === ":" || text[i - 1] === ";";
}

export interface ScannedString {
	contentStart: number;
	contentEnd: number;
	/** Where to continue lexing. */
	next: number;
}

/** Scans the string that starts with the quote at `start`. */
export function scanString(text: string, start: number, p: LanguageProfile): ScannedString {
	const quote = text[start];
	if (p.tripleQuotes && text.startsWith(quote + quote + quote, start)) {
		const contentStart = start + 3;
		const close = text.indexOf(quote + quote + quote, contentStart);
		return { contentStart, contentEnd: close < 0 ? text.length : close, next: close < 0 ? text.length : close + 3 };
	}
	const escape = quote === '"' ? p.escapeDouble : p.escapeSingle;
	const multiline = quote === "`" && p.backtickStrings;
	let i = start + 1;
	while (i < text.length) {
		const c = text[i];
		if (c === quote) {
			if (p.doubledQuotes && text[i + 1] === quote) {
				i += 2;
				continue;
			}
			return { contentStart: start + 1, contentEnd: i, next: i + 1 };
		}
		if (escape !== null && c === escape && i + 1 < text.length) {
			i += 2;
			continue;
		}
		if (c === "\n" && !multiline) break;
		i++;
	}
	return { contentStart: start + 1, contentEnd: i, next: i };
}

/** Splits text into code and string spans, leaving comments and docstrings out. */
export function lex(text: string, p: LanguageProfile): Span[] {
	const spans: Span[] = [];
	const n = text.length;
	let textStart = 0;
	let i = 0;
	const closeText = (end: number) => {
		if (end > textStart) spans.push({ kind: "text", start: textStart, end });
	};
	while (i < n) {
		const c = text[i];
		let jump = -1;
		for (const [open, close] of p.blockComments) {
			if (text.startsWith(open, i)) {
				const end = text.indexOf(close, i + open.length);
				jump = end < 0 ? n : end + close.length;
				break;
			}
		}
		if (jump < 0) {
			if (p.lineComments.includes("hash") && c === "#") jump = lineEnd(text, i);
			else if (p.lineComments.includes("slash") && c === "/" && text[i + 1] === "/") jump = lineEnd(text, i);
			else if (p.lineComments.includes("dash") && c === "-" && text[i + 1] === "-") jump = lineEnd(text, i);
			else if (p.lineComments.includes("rem") && (text.startsWith("::", i) || (atLineStart(text, i) && /^rem[\s]/i.test(text.slice(i, i + 4))))) {
				jump = lineEnd(text, i);
			}
		}
		if (jump >= 0) {
			closeText(i);
			i = jump;
			textStart = i;
			continue;
		}
		if (c === '"' || c === "'" || (c === "`" && p.backtickStrings)) {
			const isDocstring = p.tripleQuotes && text.startsWith(c + c + c, i) && atDocstringPosition(text, i);
			const scanned = scanString(text, i, p);
			closeText(i);
			if (!isDocstring) spans.push({ kind: "string", start: scanned.contentStart, end: scanned.contentEnd });
			i = scanned.next;
			textStart = i;
			continue;
		}
		i++;
	}
	closeText(n);
	return spans;
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Characters a file name is built from inside a quoted string. */
const NAME_CHARS = "A-Za-z0-9_./\\\\~@:+\\-${}";
/** Extra characters a shell word may contain. */
const WORD_CHARS = NAME_CHARS + "*?\\[\\]!";

/**
 * A name needs a real start: not just punctuation before the extension. The exception is a file
 * whose own name starts with the dot, as `.env` or `.gitignore`: nothing can come before that dot,
 * so its name has no stem, or a stem that ends with the folder, as in `config/.env`.
 */
function stemOk(stem: string | undefined): boolean {
	if (stem === "" || stem === undefined) return true;
	if (/[*?]/.test(stem)) return /[A-Za-z0-9_*?]/.test(stem);
	if (/[/\\]$/.test(stem)) return true;
	return /[A-Za-z0-9_$}\])]$/.test(stem);
}

/**
 * Where a name without a stem may start: at the dot of `.env`, after anything but the characters
 * of a name and the signs of a glob, a pattern or a variable, as in `*.env` or `${name%.env}`.
 */
const NAME_START = `(?<![${WORD_CHARS}$%^])`;
/**
 * The name of a file that is only a dot and more, as `.gitignore`, which has no type of its own.
 * It is taken whole only where such a name starts: at the beginning, or after a folder.
 */
const DOT_NAME = `(?<![\\w.~@:+\\-{}$]\\.)[A-Za-z][A-Za-z0-9_-]{1,39}(?![A-Za-z0-9_-])`;

/** A name with a directory and no extension, such as `private/credentials`, still needs to look like one. */
function folderNameOk(name: string): boolean {
	return /\w/.test(name) && /[\w/~)\]}]$/.test(name);
}

function extAlternation(exts: readonly string[]): string {
	return [...exts]
		.sort((a, b) => b.length - a.length)
		.map(escapeRegExp)
		.join("|");
}

function stripScheme(ref: string): string {
	return ref.replace(/^file:\/\/\/?/i, "");
}

/** A name as the scanner takes it from a string: without a flag in front and without trailing punctuation. */
function plainName(content: string): string {
	return stripScheme(content.trim())
		.replace(/[.,;:!]+$/, "")
		.replace(/^(--?[A-Za-z][\w-]*)=/, "");
}

interface Matchers {
	/** How a protected file type ends a name. */
	ending: string;
	/** The stem of a name: at least one character, the longest first or the shortest first. */
	stem: string;
	/** The whole string is one name: `data/sales.csv`. */
	whole: RegExp;
	/** A name inside a longer string. */
	inner: RegExp;
	/** A name with a directory and no extension, as in `private/credentials`. Only when names of any type are reported. */
	folder?: RegExp;
}

/** The name a match stands for: the stem is its first group and the type its second. A match without a stem is a lone dot name, as `.env`. */
function named(ref: string, match: RegExpMatchArray): Pick<RefHit, "ref" | "ext" | "lone"> {
	return { ref, ext: match[2].toLowerCase(), ...(match[1] === undefined || match[1] === "" ? { lone: true } : {}) };
}

/** Finds references in one quoted string. `write` when the code writes the file it names. */
function fromString(text: string, span: Span, p: LanguageProfile, m: Matchers, write: boolean): RefHit[] {
	let content = text.slice(span.start, span.end);
	// PowerShell's only escape is the backtick; backslashes elsewhere are kept, since they are
	// common in Windows paths and raw strings.
	if (p.escapeDouble === "`" && text[span.start - 1] === '"') content = content.replace(/`(.)/g, "$1");
	const lead = content.length - content.trimStart().length;
	const mark = (hit: RefHit): RefHit => (write ? { ...hit, write: true } : hit);
	// A string may carry a flag: `--input=data.csv`.
	const trimmed = plainName(content);
	// A string that is a single name may hold template placeholders, as in `{dir}/file_{i}.csv`.
	const asWhole = m.whole.exec(trimmed);
	if (asWhole && !/\s/.test(trimmed) && stemOk(asWhole[1])) {
		return [mark({ ...named(trimmed, asWhole), index: span.start + lead })];
	}
	const asFolder = m.folder?.exec(trimmed);
	if (asFolder && !/\s/.test(trimmed) && folderNameOk(asFolder[1])) {
		return [mark({ ref: trimmed, ext: "", index: span.start + lead })];
	}
	const hits: RefHit[] = [];
	for (const match of content.matchAll(m.inner)) {
		if (!stemOk(match[1])) continue;
		hits.push(mark({ ...named(stripScheme(match[0]), match), index: span.start + match.index }));
	}
	if (m.folder) {
		for (const match of content.matchAll(m.folder)) {
			const index = span.start + match.index;
			// A name that ends with a type was already taken whole.
			if (!folderNameOk(match[1]) || hits.some((hit) => hit.index === index)) continue;
			hits.push(mark({ ref: stripScheme(match[0]), ext: "", index }));
		}
	}
	return hits;
}

/**
 * The matchers for files of `exts`. A name of any type is taken whole, as in `a.csv.gz`, so it needs the longest start.
 *
 * A name may have no stem, which is a file whose name starts with the dot: `.env`, `./.env`. With
 * path rules, such a name counts whole even without a type of its own, as `.gitignore`. A name
 * ends before a folder separator, so that `~/.ssh/id_rsa` is not cut into the file `~/.ssh`.
 */
function matchersFor(exts: readonly string[], paths: boolean): Matchers {
	const types = extAlternation(exts);
	const all = paths ? `${types ? `${types}|` : ""}${DOT_NAME}|[A-Za-z0-9]{1,8}` : types;
	// The stem has at least one character, so that a name without one goes by the clean start.
	const stem = paths ? "+" : "+?";
	const ending = `\\.((?:${all}))(?![A-Za-z0-9/\\\\])`;
	return {
		ending,
		stem,
		whole: new RegExp(`^(.*?)\\.((?:${all}))$`, "i"),
		inner: new RegExp(`(?:([${NAME_CHARS}]${stem})|${NAME_START})${ending}`, "gi"),
		...(paths ? { folder: new RegExp(`([${WORD_CHARS}]*\\/[${WORD_CHARS}]*)`, "g") } : {}),
	};
}

/**
 * The protected files a single name stands for, judged as a name built from pieces is:
 * `data/sales.csv`, `private/{name}`, `{base}/*.csv`. The names are returned as given.
 */
export function referencesIn(name: string, exts: readonly string[], paths: boolean): Array<Pick<RefHit, "ref" | "ext" | "lone">> {
	const lower = name.toLowerCase();
	if (name.trim() === "" || (!paths && !exts.some((ext) => lower.includes(`.${ext}`)))) return [];
	const m = matchersFor(exts, paths);
	const trimmed = plainName(name);
	if (/\s/.test(trimmed)) return [];
	const asWhole = m.whole.exec(trimmed);
	if (asWhole && stemOk(asWhole[1])) return [named(trimmed, asWhole)];
	const asFolder = m.folder?.exec(trimmed);
	if (asFolder && folderNameOk(asFolder[1])) return [{ ref: trimmed, ext: "" }];
	return [...trimmed.matchAll(m.inner)].filter((match) => stemOk(match[1])).map((match) => named(stripScheme(match[0]), match));
}

/**
 * Finds the references in `text` to files of one of `exts`.
 *
 * With `paths`, names of any file type are reported as well, because a path rule may protect a
 * folder whatever its files are called. The guard decides which of those names count.
 *
 * A name the code writes instead of reading (`to_csv("out.csv")`, `> out.csv`) is left out, unless
 * `writes` asks for it; it then comes marked `write`. A name that is only mentioned never comes.
 */
export function findReferences(text: string, exts: readonly string[], p: LanguageProfile, paths = false, writes = false): RefHit[] {
	if (text.length === 0 || (exts.length === 0 && !paths)) return [];
	const lower = text.toLowerCase();
	if (!paths && !exts.some((ext) => lower.includes(`.${ext}`))) return [];

	const m = matchersFor(exts, paths);
	// A bare word in a command needs the start that `paths` chooses, as the names in strings do.
	const bare = new RegExp(`(?:([${WORD_CHARS}]${m.stem})|${NAME_START})${m.ending}`, "gi");

	const hits: RefHit[] = [];
	for (const span of lex(text, p)) {
		if (span.kind === "string") {
			const lineBefore = text.slice(lineStartOf(text, span.start), span.start);
			const usage = usageOfString(text, span, lineBefore);
			if (usage === "mention" || (usage === "write" && !writes)) continue;
			hits.push(...fromString(text, span, p, m, usage === "write"));
		} else if (p.mode === "tokens") {
			const chunk = text.slice(span.start, span.end);
			for (const match of chunk.matchAll(bare)) {
				if (!stemOk(match[1])) continue;
				const index = span.start + match.index;
				const lineBefore = text.slice(lineStartOf(text, index), index);
				const usage = usageOfBare(lineBefore);
				if (usage === "mention" || (usage === "write" && !writes)) continue;
				hits.push({ ...named(stripScheme(match[0]), match), index, ...(usage === "write" ? { write: true } : {}) });
			}
			if (m.folder) {
				for (const match of chunk.matchAll(m.folder)) {
					const index = span.start + match.index;
					// A name that ends with a type was already taken whole.
					if (!folderNameOk(match[1]) || hits.some((hit) => hit.index === index)) continue;
					const lineBefore = text.slice(lineStartOf(text, index), index);
					if (usageOfBare(lineBefore) !== "read") continue;
					hits.push({ ref: stripScheme(match[0]), ext: "", index });
				}
			}
		}
	}
	return hits;
}
