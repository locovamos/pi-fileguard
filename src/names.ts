/**
 * Names that code builds at run time.
 *
 * The scanner (refs.ts) sees the names that are written in a program. This module follows the ones
 * a program assembles when it runs, as far as reading goes:
 *
 *  - A variable that holds a name is followed: after `folder = "private"`, `open(folder + "/" + name)`
 *    is read like `open("private/" + name)`, so the rule for the folder covers it.
 *  - A call that lists a folder, such as `os.listdir("private")`, counts as reading the files in it.
 *  - What stays unknown is reported with where it comes from: pieces the code does not show, an
 *    environment variable, a question to the user, a folder the code does not name.
 *
 * A name that a function receives as a parameter is left alone, because it is checked where the
 * function is called with the name written out; a file handle is checked where it was opened. For
 * commands, a variable is only worth a report when it stands in a path, is named like a file, or is
 * given to a command that reads files. Nothing here runs the code.
 */

import { LEADING_WORDS, type ShellFlavor, type ShellSegment } from "./shell.ts";
import {
	hasGlobChars,
	isNonReadCall,
	isOutputWord,
	lex,
	NON_READ_COMMANDS,
	referencesIn,
	scanString,
	type LanguageProfile,
	type Span,
	type Syntax,
} from "./refs.ts";

/** Where a name comes from when the code does not show it. */
export type Origin = "environment" | "input" | "unknown";

/** A file or folder found by following variables: `private/` in `open(folder + "/" + name)`. */
export interface RuntimeRef {
	ref: string;
	ext: string;
	/** Offset of the read in the scanned text. */
	index: number;
	/** The name is a folder, and the call reads whatever is in it. */
	folder: boolean;
	/** The name is a dot and more with no folder before it, as `.env`; it counts only when the file is there. */
	lone?: boolean;
}

/** A read whose name the code does not show. */
export interface UnknownName {
	/** Offset of the read in the scanned text. */
	index: number;
	/** The read as written, shortened: `open(folder + "/" + name)`, `$file`. */
	text: string;
	origin: Origin | "listing";
}

export interface RuntimeNames {
	refs: RuntimeRef[];
	unknown: UnknownName[];
	/** Ranges of the scanned text whose string literals the folded names stand for. */
	covered: Array<[number, number]>;
}

const EMPTY: RuntimeNames = { refs: [], unknown: [], covered: [] };

/** Text longer than this is not analysed: the usual script is a few kilobytes. */
const MAX_ANALYZED_CHARS = 400_000;
/** How far a bracket, an argument or a statement is looked for. */
const MAX_LOOKAHEAD = 2_000;
const MAX_SHOWN = 60;

/*
 * Calls that read a file and calls that list a folder, by the last word of their name and, where
 * that word alone would be ambiguous, by the whole name.
 */

const READ_WORDS = new Set([
	"open", "fopen", "freopen", "io_open", "file", "document", "workbook", "excelfile", "load", "read", "slurp", "import",
	"require", "fromfile", "loadtxt", "genfromtxt", "loadmat", "unzip", "extract", "extractall", "copy", "copyfile",
	"copy_file", "copyfileasync", "copy_sync", "file_get_contents", "readfile", "simplexml_load_file", "foreach", "binread",
]);
const READ_PATTERN =
	/^(read|load)_[a-z0-9_]+$|^(read|load)file$|^read(file|text|all|string|lines|to_string|to_end)[a-z_]*$|^readrds$|^fread$|reader$|inputstream$/;
const READ_CHAIN = /^read\.[a-z0-9_]+$|^(java\.n\.io\.)?files\.(lines|readstring|readalllines)$/;

const LIST_WORDS = new Set([
	"listdir", "scandir", "walk", "fwalk", "walksync", "walk_sync", "iterdir", "glob", "iglob", "rglob", "globby", "glob_sync",
	"readdir", "readdirsync", "read_dir", "list_files", "listfiles", "listfilessync", "filelist", "namelist", "walkdir",
]);
const LIST_CHAIN = /^list\.files$|^dir\.(children|entries|glob)$|^(java\.n\.io\.)?files\.(list|walk|find)$/;

/** Calls that join their arguments into one path, and calls that return their argument as a path. */
const JOIN_WORDS = new Set(["join", "joinpath", "join-path"]);
const JOIN_CALLS = new Set([
	"os.path.join", "posixpath.join", "path.join", "path.posix.join", "path.win32.join", "file.path", "file.join", "os.sep.join",
]);
const WRAP_WORDS = new Set([
	"abspath", "normpath", "expanduser", "realpath", "fspath", "path", "get", "of", "resolve", "absolute", "as_posix", "tostring",
	"string", "text", "str", "expandvars", "canonicalize", "normalize", "dirname", "joinpath", "resolvepath", "makepath",
]);
const WRAP_CALLS = new Set(["pathlib.path", "pathlib.purepath", "paths.get", "file", "zipfile"]);
/** Modules, which are not pieces of a path: `os.path.join(a, b)` has no `os.path` in it. */
const MODULES = new Set([
	"os", "posixpath", "pathlib", "path", "file", "files", "paths", "fs", "io", "sys", "shutil", "json", "csv", "glob", "np", "pd",
	"pandas", "url", "os.path", "pathlib.path", "path.posix", "path.win32",
]);
/** Calls that answer the working folder, or the home folder. */
const CWD_CALLS = new Set(["os.getcwd", "path.cwd", "process.cwd", "getcwd", "os.getcwdb"]);
const HOME_CALLS = new Set(["path.home", "pathlib.path.home"]);

/** Words that are never the name of a function or a variable that is followed. */
const KEYWORDS = new Set([
	"if", "for", "while", "switch", "catch", "return", "else", "function", "fn", "func", "fun", "sub", "def", "new", "do", "try",
	"with", "synchronized", "when", "match", "using", "lock", "elseif", "elif", "until", "unless", "await", "yield", "case", "in",
	"not", "and", "or", "typeof", "delete", "void", "then", "static", "export", "default", "class", "struct", "enum", "interface",
	"launch", "run",
]);

/** Where a value comes from, as far as the code shows. */
type Source = Origin | "argument" | "param" | "handle" | "literal";

const ENVIRONMENT = /environ|getenv|process\.env|\$env:|std::env|env::var|getenvironmentvariable|^env[\[{]/;
const INPUT_CALL = /^(input|raw_input|readline|read_line|prompt|ask|askquestion|question|gets|scan)$/;
/** A program's own arguments, which are written out where it is started. */
const ARGUMENT = /argv|os\.args|args\.args|commandline|params\.argv|^args(\[|$)/;
const HOME_VARIABLE = /^(home|userprofile|homedir|env:home|env:userprofile)$/;
/** A shell parameter that stands for the arguments a script or a function was given. */
const POSITIONAL = /^([0-9]|@|\*|#|\?|!|\$|args|pscmdparams|this|_)$/;
/** Variable names that stand for a file. */
const FILE_NAMED = /file|path|dir|folder|input|infile|src|source|config|conf$|\bdb$|csv|xlsx?|docx?|parquet|json|dump|backup|model|weights|ckpt/i;

/** The strictest of several sources counts: what the user would most want to know. */
const RANK: Record<Source, number> = { environment: 4, input: 3, unknown: 2, argument: 1, handle: 1, param: 0, literal: 0 };

const isShell = (syntax: Syntax): boolean => syntax === "shell" || syntax === "powershell" || syntax === "batch";
const lastSegment = (chain: string): string => {
	const cut = chain.lastIndexOf(".");
	return cut < 0 ? chain : chain.slice(cut + 1);
};
const isReadCall = (last: string, chain: string): boolean => READ_WORDS.has(last) || READ_PATTERN.test(last) || READ_CHAIN.test(chain);
const isListCall = (last: string, chain: string): boolean => LIST_WORDS.has(last) || LIST_CHAIN.test(chain);
const strictest = (sources: Source[]): Source => sources.reduce((a, b) => (RANK[b] > RANK[a] ? b : a), "param");
const shorten = (text: string): string => {
	const line = text.trim().split("\n")[0] ?? "";
	return line.length > MAX_SHOWN ? line.slice(0, MAX_SHOWN - 1) + "…" : line;
};

/* ------------------------------------------------------------------------------------------------
 * Brackets and arguments
 */

/** The index of the bracket that closes the one at `open`, or -1. */
function matchForward(text: string, open: number, pair: [string, string], limit = MAX_LOOKAHEAD): number {
	let depth = 0;
	const end = Math.min(text.length, open + limit);
	for (let i = open; i < end; i++) {
		if (text[i] === pair[0]) depth++;
		else if (text[i] === pair[1] && --depth === 0) return i;
	}
	return -1;
}

/** The index of the bracket that opens the one at `close`, or -1. */
function matchBackward(text: string, close: number, pair: [string, string]): number {
	let depth = 0;
	for (let i = close; i >= Math.max(0, close - MAX_LOOKAHEAD); i--) {
		if (text[i] === pair[1]) depth++;
		else if (text[i] === pair[0] && --depth === 0) return i;
	}
	return -1;
}

/** Where to continue after the call whose first bracket is at `open`. */
const afterBracket = (text: string, open: number): number => {
	const close = matchForward(text, open, ["(", ")"]);
	return (close < 0 ? text.length : close) + 1;
};

/** The arguments of a call, split at the commas that are not inside brackets or strings. */
function splitArguments(text: string): Array<{ text: string; start: number }> {
	const args: Array<{ text: string; start: number }> = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i <= text.length; i++) {
		const c = text[i] as string;
		if (c === '"' || c === "'" || c === "`") {
			let j = i + 1;
			while (j < text.length && text[j] !== c && text[j] !== "\n") j += text[j] === "\\" ? 2 : 1;
			i = j;
			continue;
		}
		if (c === "(" || c === "[" || c === "{") depth++;
		else if (c === ")" || c === "]" || c === "}") depth--;
		if ((c === "," && depth === 0) || i === text.length) {
			const raw = text.slice(start, i);
			if (raw.trim() !== "") args.push({ text: raw.trim(), start: start + raw.length - raw.trimStart().length });
			start = i + 1;
		}
	}
	return args;
}

/** The end of the statement that starts at `from`: the end of the line, or further while a bracket is still open. */
function statementEnd(text: string, skeleton: string, from: number): number {
	const openBrackets = (start: number, stop: number) => {
		let depth = 0;
		for (let i = start; i < stop; i++) {
			if ("([{".includes(skeleton[i] as string)) depth++;
			else if (")]}".includes(skeleton[i] as string)) depth--;
		}
		return depth;
	};
	let end = text.indexOf("\n", from);
	if (end < 0) end = text.length;
	let depth = openBrackets(from, end);
	while (depth > 0 && end < text.length && end - from < MAX_LOOKAHEAD) {
		const next = text.indexOf("\n", end + 1);
		const stop = next < 0 ? text.length : next;
		depth += openBrackets(end, stop);
		end = stop;
	}
	return end;
}

/* ------------------------------------------------------------------------------------------------
 * The code without its strings and comments; where functions' parameters are in scope
 */

/** The text with everything blanked that is not code: comments, docstrings and what is inside quotes. */
function skeletonOf(text: string, spans: Span[]): { skeleton: string; code: Uint8Array } {
	const chars: string[] = new Array(text.length).fill(" ");
	const code = new Uint8Array(text.length);
	for (const span of spans) {
		if (span.kind !== "text") continue;
		for (let i = span.start; i < span.end; i++) {
			chars[i] = text[i] as string;
			code[i] = 1;
		}
	}
	// Lines stay where they are, also inside comments and strings.
	for (let i = 0; i < text.length; i++) if (text[i] === "\n") chars[i] = "\n";
	return { skeleton: chars.join(""), code };
}

interface Scope {
	params: Set<string>;
	start: number;
	end: number;
}

/** The number of spaces and tabs that start the line at `lineStart`. */
function indentation(skeleton: string, lineStart: number): number {
	return /^[ \t]*/.exec(skeleton.slice(lineStart, lineStart + 200))?.[0].length ?? 0;
}

const lineEndAfter = (skeleton: string, from: number): number => {
	const end = skeleton.indexOf("\n", from);
	return end < 0 ? skeleton.length : end;
};

/** Where a block that is marked by indentation ends: at the next line that is not deeper. */
function endOfBlock(skeleton: string, from: number, indent: number): number {
	for (let line = from; line < skeleton.length; ) {
		const stop = lineEndAfter(skeleton, line) + 1;
		if (skeleton.slice(line, stop).trim() !== "" && indentation(skeleton, line) <= indent) return line;
		line = stop;
	}
	return skeleton.length;
}

/** The name a parameter is bound to, from `path`, `path = "x"`, `path: str`, `String path`, `*args`. */
function paramName(piece: string): string | undefined {
	let text = piece.trim();
	let depth = 0;
	for (let i = 0; i < text.length; i++) {
		const c = text[i] as string;
		if (c === "(" || c === "[" || c === "<") depth++;
		else if (c === ")" || c === "]" || c === ">") depth--;
		else if (depth === 0 && (c === ":" || (c === "=" && text[i + 1] !== "="))) {
			text = text.slice(0, i);
			break;
		}
	}
	const names = text.match(/[A-Za-z_]\w*/g);
	return names?.[names.length - 1];
}

function paramsOf(skeleton: string, open: number): { params: Set<string>; close: number } {
	const close = matchForward(skeleton, open, ["(", ")"]);
	const end = close < 0 ? Math.min(skeleton.length, open + MAX_LOOKAHEAD) : close;
	const params = new Set<string>();
	let depth = 0;
	let start = open + 1;
	for (let i = open + 1; i <= end; i++) {
		const c = skeleton[i] as string;
		if (c === "(" || c === "[" || c === "{") depth++;
		else if (c === ")" || c === "]" || c === "}") depth--;
		if ((c === "," && depth === 0) || i === end) {
			const name = paramName(skeleton.slice(start, i));
			if (name) params.add(name);
			start = i + 1;
		}
	}
	return { params, close };
}

/** The functions of a piece of code, and where each one's parameters are in scope. */
function findScopes(skeleton: string, syntax: Syntax): Scope[] {
	if (syntax === "none" || isShell(syntax)) return [];
	const scopes: Scope[] = [];

	const add = (open: number, header: number) => {
		const { params, close } = paramsOf(skeleton, open);
		if (params.size === 0 || close < 0) return;
		// After the parameters comes a return type, then the body.
		let i = close + 1;
		while (i < skeleton.length && !"\n{;".includes(skeleton[i] as string) && i - close < 200) i++;
		let end: number;
		if (skeleton[i] === "{") end = matchForward(skeleton, i, ["{", "}"], MAX_ANALYZED_CHARS) + 1;
		else if (syntax === "braces") end = lineEndAfter(skeleton, i);
		else end = endOfBlock(skeleton, lineEndAfter(skeleton, header) + 1, indentation(skeleton, skeleton.lastIndexOf("\n", header - 1) + 1));
		scopes.push({ params, start: header, end: end > header ? end : skeleton.length });
	};

	// `def name(a):`, `fn name(a) {`, `function name(a) {`, `sub name(a) {`, and R's `function(a) {`.
	for (const match of skeleton.matchAll(/\b(?:def|fn|func|function|sub|fun)(?:[ \t]+\*?[ \t]*(?:[A-Za-z_]\w*)[ \t]*(?:<[^<>\n]*>)?[ \t]*\(|[ \t]*\()/g)) {
		add(match.index + match[0].length - 1, match.index);
	}
	if (syntax !== "braces") return scopes;
	// Arrow functions: `(path) => …`, and methods: `load(path) {`, `public void load(String path) {`.
	for (const match of skeleton.matchAll(/\(([^\n()]*)\)[ \t]*=>/g)) add(match.index, match.index);
	for (const match of skeleton.matchAll(/(^|[\n;}])([ \t]*)([^\n;{}]*?)([A-Za-z_]\w*)[ \t]*(?:<[^<>\n]*>)?[ \t]*\(/g)) {
		const name = match[4];
		if (name === undefined || KEYWORDS.has(name.toLowerCase())) continue;
		// A statement that takes a block, such as `with(model) {`, is not a function.
		if (/\b(if|for|while|switch|catch|return|else|new|do|try|with|function|fn|func|fun|sub|def|synchronized|launch|run)\b/.test(match[3])) continue;
		add(match.index + match[0].length - 1, match.index + match[1].length);
	}
	return scopes;
}

/* ------------------------------------------------------------------------------------------------
 * Strings with variables in them
 */

interface Part {
	text: string;
	/** The code, or the variable name, that a placeholder stands for. */
	expr?: string;
	index: number;
}

/** An f-string's `{name!r:>10}`: the expression up to the conversion and the format. */
function expressionOf(placeholder: string): string {
	let depth = 0;
	for (let i = 0; i < placeholder.length; i++) {
		const c = placeholder[i] as string;
		if ("([{".includes(c)) depth++;
		else if (")]}".includes(c)) depth--;
		else if (depth === 0 && (c === "!" || c === ":")) return placeholder.slice(0, i);
		else if (c === "'" || c === '"') {
			const close = placeholder.indexOf(c, i + 1);
			if (close < 0) break;
			i = close;
		}
	}
	return placeholder;
}

const PLACEHOLDERS: Record<string, RegExp> = {
	/** Python: `{name}`, `{{` for a literal brace. */
	python: /\{\{|\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/y,
	/** A JavaScript template literal: `${name}`. */
	template: /\$\{([^{}]*)\}/y,
	/** A command's double quotes: `$name`, `${name}`, `${name:-default}`, `$(name)`, PowerShell's `$env:name`. */
	shell: /\$(?:\{([A-Za-z_]\w*)(?::[-+?=[^}]*)?\}|\(([A-Za-z_]\w*)\)|(env:[A-Za-z_]\w*)|([A-Za-z_]\w*)|([0-9@*#?!$]+))/y,
	batch: /%([A-Za-z_]\w*|[0-9])%/y,
	/** Ruby's `#{name}`; `$name` in what looks like a path, as in Julia, Perl and Tcl. */
	end: /#\{([^{}]*)\}|\$([A-Za-z_]\w*)/y,
};

/** Splits the content of a string into its literal text and the placeholders in it. */
function interpolation(content: string, quote: string, prefix: string, syntax: Syntax): Part[] {
	let kind: string | undefined;
	if (syntax === "python" && /f/i.test(prefix)) kind = "python";
	else if (quote === "`" && syntax === "braces") kind = "template";
	else if (quote === '"' && (syntax === "shell" || syntax === "powershell")) kind = "shell";
	else if (quote === '"' && syntax === "batch") kind = "batch";
	else if (quote === '"' && syntax === "end") kind = "end";
	if (kind === undefined) return [{ text: content, index: 0 }];
	const pattern = PLACEHOLDERS[kind] as RegExp;
	const parts: Part[] = [];
	let literal = "";
	let since = 0;
	for (let i = 0; i < content.length; ) {
		// `$name` in Ruby, Julia or Perl only counts in what looks like a path.
		if (kind === "end" && content[i] === "$" && !content.includes("/")) {
			literal += content[i++];
			continue;
		}
		pattern.lastIndex = i;
		const match = pattern.exec(content);
		if (!match) {
			if (literal === "") since = i;
			literal += content[i++];
			continue;
		}
		if (literal !== "") parts.push({ text: literal, index: since });
		literal = "";
		if (match[0] === "{{") literal = "{";
		else parts.push({ text: "", expr: kind === "python" ? expressionOf(match[1] ?? "") : (match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5]), index: i });
		since = i + match[0].length;
		i = since;
	}
	if (literal !== "") parts.push({ text: literal, index: since });
	return parts;
}

/* ------------------------------------------------------------------------------------------------
 * Following names in code
 */

interface Atom {
	/** The expression as written: `folder`, `args.input`, `os.environ["X"]`, `os.getenv`. */
	text: string;
	/** The first name of the expression, which is where its value comes from. */
	base: string;
	offset: number;
	/** The expression calls something, so its value is computed. */
	call: boolean;
}

interface Folded {
	/** The name with what is known filled in and the rest as `{name}`: `private/{name}`. */
	pattern: string;
	atoms: Atom[];
	opaque: boolean;
	/** Ranges of string literals in the scanned text that the pattern is made of. */
	literals: Array<[number, number]>;
}

interface Binding {
	source: Source;
	/** The name, when the source is a written-out literal. */
	value?: string;
	start: number;
	end: number;
}

const emptyFolded = (): Folded => ({ pattern: "", atoms: [], opaque: false, literals: [] });

/** `folder = "private"`, `let p = "x"`, `path: str = "x"`, `dir := "x"` (Go), `name <- "x"` (R). */
const ASSIGNMENT =
	/(^|[^\w$.])((?:(?:const|let|var|static|final|my|our|local|mut|readonly|export|declare)[ \t]+)?)\$?([A-Za-z_]\w*)[ \t]*(?::[ \t]*[\w\[\]<>., |?]+?)?[ \t]*(?<![=!<>+\-*/%&|^?])(?:<-|:=|=)(?![=>])[ \t]*/g;

class Runtime {
	private readonly text: string;
	private readonly p: LanguageProfile;
	private readonly syntax: Syntax;
	private readonly exts: readonly string[];
	private readonly paths: boolean;
	private readonly skeleton: string;
	private readonly code: Uint8Array;
	private readonly scopes: Scope[];
	private readonly bindings = new Map<string, Binding[]>();
	private readonly out: RuntimeNames = { refs: [], unknown: [], covered: [] };

	constructor(text: string, p: LanguageProfile, exts: readonly string[], paths: boolean) {
		this.text = text;
		this.p = p;
		this.syntax = p.syntax;
		this.exts = exts;
		this.paths = paths;
		const built = skeletonOf(text, lex(text, p));
		this.skeleton = built.skeleton;
		this.code = built.code;
		this.scopes = findScopes(this.skeleton, this.syntax);
	}

	run(): RuntimeNames {
		// Assignments come first, so that a name is known by the time it is used.
		for (const match of this.text.matchAll(ASSIGNMENT)) {
			const name = match[3];
			// The identifier, after the space, the keyword and a `$` that may precede it.
			let at = match.index + match[1].length + match[2].length;
			if (this.text[at] === "$") at++;
			if (name === undefined || !this.code[at]) continue;
			const from = match.index + match[0].length;
			const end = statementEnd(this.text, this.skeleton, from);
			if (end <= from) continue;
			const folded = this.fold(this.text.slice(from, end), from);
			const scope = this.scopeAt(at);
			const binding: Binding = { source: "unknown", start: scope?.start ?? 0, end: scope?.end ?? this.text.length };
			if (folded.atoms.length === 0 && !folded.pattern.includes("{")) {
				binding.source = "literal";
				binding.value = folded.pattern;
			} else binding.source = strictest(folded.atoms.map((atom) => this.sourceOf(atom)));
			this.bind(name, binding);
		}
		// A loop variable takes its value from what the loop goes through: `for f in os.listdir(base)`.
		for (const match of this.text.matchAll(/(?:\bfor[ \t]+([A-Za-z_]\w*)[ \t]+in[ \t]+|\bfor[ \t]*\([ \t]*(?:(?:const|let|var)[ \t]+([A-Za-z_$][\w$]*)[ \t]+of|([A-Za-z_]\w*)[ \t]+in)[ \t]+)/g)) {
			const name = match[1] ?? match[2] ?? match[3];
			if (name === undefined || !this.code[match.index]) continue;
			const from = match.index + match[0].length;
			let end = from;
			while (end < this.text.length && !/[\n:)]/.test(this.text[end] as string)) end++;
			const folded = this.fold(this.text.slice(from, end), from);
			const scope = this.scopeAt(match.index);
			this.bind(name, {
				source: folded.atoms.length === 0 && !folded.pattern.includes("{") ? "literal" : strictest(folded.atoms.map((atom) => this.sourceOf(atom))),
				start: scope?.start ?? 0,
				end: scope?.end ?? this.text.length,
			});
		}
		for (const match of this.skeleton.matchAll(/([A-Za-z_]\w*)[ \t]*\(/g)) {
			this.visitCall(match.index, match[0].slice(0, -1).trimEnd(), match.index + match[0].length - 1);
		}
		return this.out;
	}

	private bind(name: string, binding: Binding): void {
		const list = this.bindings.get(name);
		if (list) list.push(binding);
		else this.bindings.set(name, [binding]);
	}

	/** Whether `name` is a parameter of a function that contains `pos`, also of one further out. */
	private isParam(name: string, pos: number): boolean {
		return this.scopes.some((scope) => scope.start <= pos && pos < scope.end && scope.params.has(name));
	}

	/* ---- where a value comes from ---- */

	private scopeAt(pos: number): Scope | undefined {
		let found: Scope | undefined;
		for (const scope of this.scopes) if (scope.start <= pos && pos < scope.end && (found === undefined || scope.start > found.start)) found = scope;
		return found;
	}

	/** What `name` holds at `pos`, in the innermost scope that binds it. */
	private bindingAt(name: string, pos: number): Binding | undefined {
		let start = -1;
		const applicable: Binding[] = [];
		for (const binding of this.bindings.get(name) ?? []) {
			if (!(binding.start <= pos && pos < binding.end)) continue;
			if (binding.start > start) {
				start = binding.start;
				applicable.length = 0;
			}
			if (binding.start === start) applicable.push(binding);
		}
		const first = applicable[0];
		if (first === undefined) return undefined;
		// Reassigned the same written-out name, it is still that name.
		if (applicable.every((binding) => binding.source === "literal") && new Set(applicable.map((binding) => binding.value)).size === 1) return first;
		return { source: strictest(applicable.map((binding) => binding.source)), start, end: first.end };
	}

	private sourceOf(atom: Atom): Source {
		const text = atom.text.toLowerCase();
		if (ENVIRONMENT.test(text)) return "environment";
		if (atom.call && INPUT_CALL.test(lastSegment(text))) return "input";
		if (ARGUMENT.test(text)) return "argument";
		if (!atom.call && this.isParam(atom.base, atom.offset)) return "param";
		if (!atom.call) return this.bindingAt(atom.base, atom.offset)?.source ?? "unknown";
		// The result of a call: a file handle or a folder listing is checked at that call.
		const last = lastSegment(text);
		return isListCall(last, text) || isReadCall(last, text) ? "handle" : "unknown";
	}

	/* ---- reading an expression ---- */

	private merge(out: Folded, part: Folded, withPattern: boolean): void {
		if (withPattern) out.pattern += part.pattern;
		out.atoms.push(...part.atoms);
		out.literals.push(...part.literals);
		if (part.opaque) out.opaque = true;
	}

	/** An expression that is one name: filled in when it is known, `{name}` otherwise. */
	private atom(text: string, first: string, start: number, offset: number, out: Folded): void {
		if (text === "__dirname" || text === "os.curdir") {
			out.pattern += ".";
			return;
		}
		const binding = text === first ? this.bindingAt(first, offset + start) : undefined;
		if (binding?.source === "literal" && binding.value !== undefined && !this.isParam(first, offset + start)) {
			out.pattern += binding.value;
			return;
		}
		out.atoms.push({ text, base: first, offset: offset + start, call: false });
		out.pattern += `{${first}}`;
	}

	/** A placeholder inside a string. */
	private inline(expr: string, offset: number, out: Folded, depth: number): void {
		this.merge(out, this.fold(expr, offset, depth + 1), true);
	}

	/** The call at the bracket `open`, made by `chain`, whose first name is `first` and starts at `start`. */
	private callAt(expr: string, open: number, chain: string, first: string, start: number, offset: number, out: Folded, depth: number): { tracked: boolean; next: number } {
		const close = matchForward(expr, open, ["(", ")"]);
		const next = (close < 0 ? expr.length : close) + 1;
		const args = expr.slice(open + 1, close < 0 ? expr.length : close);
		const lower = chain.toLowerCase();
		const last = lastSegment(lower);
		const pieces = () => splitArguments(args).map((arg) => this.fold(arg.text, offset + open + 1 + arg.start, depth + 1));
		const join = (list: Folded[], head: string) => {
			out.pattern += head + list.map((piece) => piece.pattern).join("/");
			for (const piece of list) this.merge(out, piece, false);
		};

		if (CWD_CALLS.has(lower) || HOME_CALLS.has(lower)) {
			out.pattern += HOME_CALLS.has(lower) ? "~" : ".";
			return { tracked: true, next };
		}
		if (JOIN_WORDS.has(last) || JOIN_CALLS.has(lower)) {
			// A method joins its own object first: `base.joinpath(name)`.
			const receiver = lower.slice(0, lower.length - last.length - 1);
			const head = chain.includes(".") && !JOIN_CALLS.has(lower) && !MODULES.has(receiver) ? `{${first}}` : "";
			if (head !== "") out.atoms.push({ text: receiver, base: first, offset: offset + start, call: false });
			join(pieces(), head);
			return { tracked: true, next };
		}
		if (WRAP_WORDS.has(last) || WRAP_CALLS.has(lower)) {
			const list = pieces();
			// The folder a script lies in.
			if (last === "dirname" && list.length === 1 && list[0]?.pattern === "{__file__}") out.pattern += ".";
			else join(list, "");
			return { tracked: true, next };
		}
		// Another call computes its value. Its name says where the value comes from, and its arguments count.
		out.atoms.push({ text: chain, base: first, offset: offset + start, call: true });
		out.pattern += `{${last}}`;
		this.merge(out, this.fold(args, offset + open + 1, depth + 1), false);
		out.opaque = true;
		return { tracked: false, next };
	}

	/** A name with the attributes, subscripts and calls that follow it. Returns where it all ends. */
	private chainAt(expr: string, start: number, offset: number, out: Folded, depth: number): number {
		let i = start;
		while (i < expr.length && /[\w$]/.test(expr[i] as string)) i++;
		// A string's prefix, as the `f` of an f-string or the `b` of bytes, is not a name.
		if (expr[i] === '"' || expr[i] === "'" || expr[i] === "`") return i;
		// A `$` in front of a name, as in Perl, is not part of it.
		const first = expr.slice(start, i).replace(/^\$+/, "");
		let chain = first;
		let text = first;
		/** After a call, its value is a path that is still followed, or a value that is not a path. */
		let after: "none" | "tracked" | "opaque" = "none";
		/** Skips the rest of what is made of the value: `.name`, `[0]`, `.read()`. */
		const skipRest = (): number => {
			let j = i;
			while (j < expr.length && /[.\[\]\w$?]/.test(expr[j] as string)) j = expr[j] === "(" ? afterBracket(expr, j) : j + 1;
			return j;
		};
		for (;;) {
			let s = i;
			while (s < expr.length && expr[s] === " ") s++;
			if (expr[s] === "(") {
				if (after !== "none") {
					out.opaque = true;
					return skipRest();
				}
				const result = this.callAt(expr, s, chain, first, start, offset, out, depth);
				after = result.tracked ? "tracked" : "opaque";
				i = result.next;
				continue;
			}
			if (expr[s] === "." || expr.startsWith("?.", s)) {
				const q = expr[s] === "." ? s + 1 : s + 2;
				if (!/[A-Za-z_$]/.test(expr[q] ?? "")) break;
				let t = q;
				while (t < expr.length && /[\w$]/.test(expr[t] as string)) t++;
				const word = expr.slice(q, t);
				let u = t;
				while (u < expr.length && expr[u] === " ") u++;
				if (expr[u] === "(") {
					if (after === "none") {
						const result = this.callAt(expr, u, `${chain}.${word}`, first, start, offset, out, depth);
						after = result.tracked ? "tracked" : "opaque";
						i = result.next;
						continue;
					}
					// A second call on the value: only one that returns the same path keeps it followed.
					if (after === "tracked" && WRAP_WORDS.has(word.toLowerCase())) {
						i = afterBracket(expr, u);
						continue;
					}
					out.opaque = true;
					return skipRest();
				}
				if (after !== "none") {
					// The `.parent` of a path is its folder; any other attribute is a value that is not a path.
					if (after === "tracked" && word === "parent") out.pattern = out.pattern.includes("/") ? (out.pattern.replace(/[^/]*\/$/, "") || ".") : ".";
					else {
						out.opaque = true;
						return skipRest();
					}
					i = t;
					continue;
				}
				chain += `.${word}`;
				text += expr.slice(i, t);
				i = t;
				continue;
			}
			if (expr[s] === "[") {
				const close = matchForward(expr, s, ["[", "]"]);
				if (close < 0) break;
				if (after !== "none") {
					out.opaque = true;
					return skipRest();
				}
				// What is in brackets is a key or an index, not a piece of the name.
				const inner = this.fold(expr.slice(s + 1, close), offset + s + 1, depth + 1);
				out.literals.push(...inner.literals);
				if (inner.opaque) out.opaque = true;
				text += expr.slice(i, close + 1);
				i = close + 1;
				continue;
			}
			break;
		}
		if (after === "none") this.atom(text, first, start, offset, out);
		return i;
	}

	/** Reads an expression into a pattern, as far as it is a name built from known and unknown pieces. */
	private fold(expr: string, offset: number, depth = 0): Folded {
		const out = emptyFolded();
		if (depth > 8) {
			out.opaque = true;
			return out;
		}
		let i = 0;
		while (i < expr.length) {
			const c = expr[i] as string;
			if (" \t\r\n+,".includes(c)) {
				i++;
				continue;
			}
			if (c === '"' || c === "'" || (c === "`" && this.p.backtickStrings)) {
				const scanned = scanString(expr, i, this.p);
				const content = expr.slice(scanned.contentStart, scanned.contentEnd);
				const prefix = /[A-Za-z]{0,2}$/.exec(expr.slice(0, i))?.[0] ?? "";
				const before = out.pattern.length;
				for (const part of interpolation(content, c, prefix, this.syntax)) {
					if (part.expr === undefined) out.pattern += part.text;
					else this.inline(part.expr, offset + part.index, out, depth);
				}
				// What the string adds to the pattern stands for all of it only when no variable is left in it.
				if (!out.pattern.slice(before).includes("{")) out.literals.push([offset + scanned.contentStart, offset + scanned.contentEnd]);
				i = scanned.next;
				continue;
			}
			if (/[A-Za-z_$]/.test(c)) {
				i = this.chainAt(expr, i, offset, out, depth);
				continue;
			}
			// Any other character is part of a name, as a digit or a separator in a path written without quotes.
			if (/[\w./\\~@:-]/.test(c)) {
				out.pattern += c;
				i++;
				continue;
			}
			out.opaque = true;
			i++;
		}
		return out;
	}

	/* ---- the calls that read ---- */

	/** The call whose name starts at `nameStart`; `open` is the index of its first bracket. */
	private visitCall(nameStart: number, name: string, open: number): void {		const before = this.skeleton.slice(Math.max(0, nameStart - MAX_LOOKAHEAD), nameStart);
		// The name the call is made on, when it is written with dots: `os.path.join`, `read.csv`.
		const dotted = /([A-Za-z_$][\w$]*(?:[ \t]*\.[ \t]*[A-Za-z_$][\w$]*)*)[ \t]*$/.exec(before.replace(/[ \t]*\.[ \t]*$/, ""));
		const onResult = /\)[ \t]*\.[ \t]*$/.exec(before);
		let chain = name;
		/** The call a method is made on, as in `Path("private").iterdir()`. */
		let receiver = -1;
		let receiverName = "";
		if (dotted && !KEYWORDS.has(dotted[1].toLowerCase())) chain = dotted[1].replace(/[ \t]/g, "") + `.${name}`;
		else if (onResult) {
			receiver = matchBackward(this.skeleton, nameStart - onResult[0].length, ["(", ")"]);
			const maker = /([A-Za-z_$][\w$]*(?:[ \t]*\.[ \t]*[A-Za-z_$][\w$]*)*)[ \t]*$/.exec(this.skeleton.slice(Math.max(0, receiver - MAX_LOOKAHEAD), receiver));
			receiverName = lastSegment((maker?.[1] ?? "").toLowerCase());
		}
		const lower = chain.toLowerCase();
		const last = lastSegment(lower);
		const list = isListCall(last, lower);
		if (!list && !isReadCall(last, lower)) return;
		// A method on a file that was just opened reads nothing more: `open(path).read()`.
		if (receiver >= 0 && (isReadCall(receiverName, receiverName) || isListCall(receiverName, receiverName))) return;

		/** The first argument of the call whose first bracket is at `at`. */
		const firstArgument = (at: number) => {
			const close = matchForward(this.skeleton, at, ["(", ")"]);
			const end = close < 0 ? this.skeleton.length : close;
			const first = splitArguments(this.text.slice(at + 1, end))[0];
			const start = at + 1 + (first?.start ?? 0);
			return { text: first === undefined ? "" : first.text, offset: start, close };
		};
		const arg = firstArgument(open);
		// `open(path, "w")` writes, and a few calls never read.
		if (isNonReadCall(last, this.text.slice(open + 1, arg.close < 0 ? this.text.length : arg.close))) return;

		// What the call reads: its first argument, or, for a method, what the method is made on.
		let subject: { text: string; offset: number } | undefined;
		let pattern: Folded | undefined;
		const base = receiver < 0 ? undefined : firstArgument(receiver);
		if (arg.text !== "") {
			if (list && base !== undefined && base.text !== "") {
				subject = base;
				pattern = this.fold(arg.text, arg.offset);
			} else subject = arg;
		} else if (base !== undefined && base.text !== "") subject = base;
		if (subject === undefined) return;
		const folded = this.fold(subject.text, subject.offset);
		if (pattern !== undefined) {
			this.merge(folded, pattern, false);
			folded.pattern += `${last === "rglob" ? "/**/" : "/"}${pattern.pattern}`;
		}

		const known = !folded.pattern.includes("{");
		const dynamic = folded.atoms.filter((atom) => RANK[this.sourceOf(atom)] >= RANK.unknown);
		// The `{name}` placeholders are not the braces of a glob.
		const written = folded.pattern.replace(/\{[^}]*\}/g, "");
		const glob = hasGlobChars(written);
		const cut = folded.pattern.lastIndexOf("/");
		const dir = cut >= 0 ? folded.pattern.slice(0, cut + 1) : "";
		const at = nameStart;

		// A folder that is written out, with files whose names are not: `private/{name}`; or a folder that is listed.
		const folder = known ? list && !glob && folded.pattern.trim() !== "" : !glob && dir !== "" && !dir.includes("{") && /[A-Za-z0-9_~]/.test(dir);
		if (folder) this.out.refs.push({ ref: known ? folded.pattern : dir, ext: "", index: at, folder: true });
		// Nothing is known about a name that is only placeholders, so there is no file to name.
		for (const hit of /[A-Za-z0-9]/.test(written) ? referencesIn(folded.pattern, this.exts, this.paths) : []) {
			if (folder && hit.ext === "") continue;
			this.out.refs.push({ ...hit, index: at, folder: false });
		}
		this.out.covered.push(...folded.literals);
		// A name that is only a parameter or a file handle is checked somewhere else. A name on its own
		// that comes from a call or an attribute is left alone too: only one that is built from pieces,
		// comes from outside the code, or is a folder that is listed is worth a report.
		const built = folded.pattern.replace(/\{[^}]*\}/g, "") !== "" || folded.atoms.length >= 2;
		const reported = dynamic.filter((atom) => {
			const source = this.sourceOf(atom);
			return source === "environment" || source === "input" || ((built || list) && source === "unknown");
		});
		if (reported.length > 0) {
			this.out.unknown.push({
				index: at,
				text: `${chain}(${shorten(subject.text)})`,
				origin: list ? "listing" : (strictest(reported.map((atom) => this.sourceOf(atom))) as Origin),
			});
		}
	}
}

/** The files a piece of code reads whose names it builds at run time, or undefined where they are not followed. */
export function findRuntimeNames(text: string, exts: readonly string[], p: LanguageProfile, paths: boolean): RuntimeNames | undefined {
	if (p.syntax === "none" || isShell(p.syntax) || text.length > MAX_ANALYZED_CHARS) return undefined;
	return new Runtime(text, p, exts, paths).run();
}

/* ------------------------------------------------------------------------------------------------
 * Commands
 */

/** Commands that list names without reading files. */
const LISTING_COMMANDS = new Set(["ls", "ll", "la", "l", "dir", "tree", "find", "fd", "fdfind", "locate", "gci", "get-childitem"]);
/** Commands that read the files they are given. */
const READING_COMMANDS = new Set([
	"cat", "head", "tail", "less", "more", "bat", "sort", "uniq", "wc", "grep", "egrep", "fgrep", "rg", "ag", "awk", "gawk", "sed",
	"nl", "tr", "cut", "paste", "column", "jq", "yq", "xlsx2csv", "csvcut", "csvlook", "csvstat", "csvtk", "mlr", "xsv", "file",
	"xxd", "hexdump", "od", "strings", "md5sum", "sha1sum", "sha256sum", "shasum", "cksum", "diff", "cmp", "comm", "iconv", "unzip",
	"tar", "7z", "zcat", "gzcat", "source", ".", "python", "python3", "pythonw", "py", "node", "bun", "deno", "tsx", "ts-node",
	"ruby", "perl", "php", "r", "rscript", "julia", "lua", "luajit", "psql", "mysql", "sqlite3", "duckdb", "sqlcmd", "pandoc",
	"libreoffice", "soffice", "magick", "convert", "ffmpeg", "ffprobe", "tesseract", "pdftotext", "pdfinfo", "pv",
	"get-content", "gc", "type", "import-csv", "import-excel", "select-string", "sls", "convertfrom-csv", "convertfrom-json",
	"convertfrom-yaml", "convertfrom-xml", "import-localizeddata",
]);
/** Commands that neither read a file nor name one: they print, change folders or write. */
const QUIET_COMMANDS = new Set([
	...NON_READ_COMMANDS, "export", "local", "declare", "typeset", "readonly", "unset", "set", "shift", "pwd", "rm", "mv", "ln", "touch",
	"chmod", "chown", "true", "false", "test", "[", "[[", "exit", "return", "sleep", "kill", "wait", "trap", "alias", "umask", "ulimit",
	"which", "where", "where.exe", "whatis", "command", "hash", "let", "jobs", "bg", "fg", "disown", "date", "whoami", "hostname",
	"uname", "id", "env", "yes", "clear", "reset", "tput", "stty", "history", "fc", "help", "compgen", "complete", "bind", "builtin",
	"caller", "dirs", "enable", "logout", "remove-item", "ri", "del", "erase", "move-item", "mi", "rename-item", "ren", "rni",
	"push-location", "pop-location", "select-object", "where-object", "foreach-object", "%", "measure-object", "group-object",
	"sort-object", "new-variable", "set-variable", "sv", "set-item", "si", "write", "start-sleep", "pause", "resolve-path", "rp",
	"test-path", "get-item", "gi", "get-itemproperty", "join-path", "split-path", "resolve-path",
]);
/** Commands whose last operand is a file that is written. */
const WRITES_LAST = new Set(["cp", "copy", "copy-item", "cpi", "mv", "move", "rsync", "robocopy", "xcopy", "install", "scp"]);
/** Commands whose arguments set variables: `export DIR=data`, `set NAME=value`. */
const ASSIGNING = new Set(["export", "local", "declare", "typeset", "readonly", "set", "set-env"]);
const ASSIGNMENT_WORD = /^[A-Za-z_]\w*=/;
const isFlag = (text: string): boolean => text.startsWith("-") && text !== "-";

const commandWord = (text: string): string => {
	const parts = text.split(/[\\/]/);
	return (parts[parts.length - 1] ?? "").toLowerCase().replace(/\.(exe|cmd|bat|com)$/, "");
};
const hasVariable = (word: string): boolean => word.includes("$");

interface ShellState {
	/** Variables that hold a written-out value. */
	constants: Map<string, string>;
	/** Variables that hold names the command writes out, or the arguments it was given. */
	known: Set<string>;
}

type ShellFold = { pattern: string; atoms: string[] };

/** A word of a command, with the values of its known variables filled in and the rest as `{name}`. */
function foldShellWord(word: string, state: ShellState, powershell: boolean): ShellFold {
	const parts = interpolation(word, '"', "", powershell ? "powershell" : "shell");
	const fold: ShellFold = { pattern: "", atoms: [] };
	for (const part of parts) {
		if (part.expr === undefined) {
			fold.pattern += part.text;
			continue;
		}
		const name = powershell ? part.expr.toLowerCase() : part.expr;
		// `$1`, `$@` and PowerShell's `$args` are the arguments the script or function was given, which
		// are written out where it is started.
		if (POSITIONAL.test(name)) fold.pattern += `{${name}}`;
		else if (HOME_VARIABLE.test(name)) fold.pattern += "~";
		else if (state.constants.has(name)) fold.pattern += state.constants.get(name);
		else if (state.known.has(name)) fold.pattern += `{${name}}`;
		else {
			fold.pattern += `{${name}}`;
			fold.atoms.push(name);
		}
	}
	return fold;
}

/** The variables a command sets, in the order it sets them. */
function shellState(segments: ShellSegment[], powershell: boolean): ShellState {
	const state: ShellState = { constants: new Map(), known: new Set() };
	const fold = (word: string) => foldShellWord(word, state, powershell);
	const note = (name: string, value: ShellFold) => {
		if (value.atoms.length === 0) state.constants.set(name, value.pattern);
		else if (value.atoms.every((atom) => state.known.has(atom))) state.known.add(name);
	};
	for (const { words } of segments) {
		let k = 0;
		while (k < words.length && LEADING_WORDS.has(words[k]?.text ?? "")) k++;
		const command = commandWord(words[k]?.text ?? "");
		if (command === "") continue;
		if (powershell) {
			// `$dir = "private"`, or `$full = Join-Path $dir "notes.txt"`.
			for (let j = k; j + 2 < words.length; j++) {
				if (!words[j]?.text.startsWith("$") || words[j + 1]?.text !== "=") continue;
				const value = words.slice(j + 2).map((word) => word.text);
				const folds = value.slice(1).map(fold);
				note(
					words[j].text.slice(1),
					/^:?&?join-path$/i.test(value[0] ?? "")
						? { pattern: folds.map((item) => item.pattern).join("/"), atoms: folds.flatMap((item) => item.atoms) }
						: fold(value.join(" ")),
				);
				break;
			}
			// `foreach ($f in $files)`, which the tokenizer splits at the brackets.
			if (words[k]?.text.startsWith("$") && words[k + 1]?.text === "in" && words.slice(k + 2).every((word) => fold(word.text).atoms.length === 0)) {
				state.known.add(words[k].text.slice(1).toLowerCase());
			}
			continue;
		}
		// `for f in a.csv b.csv` makes `f` stand for written-out names.
		if (command === "for" && words[k + 1] !== undefined && words[k + 2]?.text === "in") {
			const iterable = words.slice(k + 3);
			if (iterable.length > 0 && iterable.every((word) => !word.text.includes("$") && fold(word.text).atoms.length === 0)) state.known.add(words[k + 1].text);
		}
		// A variable set for one command, or with `export`: `DIR=data python x.py`.
		const from = ASSIGNING.has(command) ? k + 1 : k;
		for (let j = from; j < words.length; j++) {
			const word = words[j];
			if (word === undefined || word.quoted || !ASSIGNMENT_WORD.test(word.text) || (j > from && !ASSIGNING.has(command))) break;
			const cut = word.text.indexOf("=");
			note(word.text.slice(0, cut), fold(word.text.slice(cut + 1)));
		}
	}
	return state;
}

/** The files a command reads through variables: `cat "$dir/$name"`, `python x.py $INPUT`. */
export function shellRuntimeNames(segments: ShellSegment[], flavor: ShellFlavor, exts: readonly string[], paths: boolean): RuntimeNames {
	const powershell = flavor === "powershell";
	if (segments.length === 0) return EMPTY;
	const out: RuntimeNames = { refs: [], unknown: [], covered: [] };
	const state = shellState(segments, powershell);
	for (const segment of segments) {
		const { words } = segment;
		let k = 0;
		while (k < words.length && LEADING_WORDS.has(words[k]?.text ?? "")) k++;
		// A PowerShell assignment: its value may read a file, `$data = Get-Content $file`.
		if (powershell && words[k]?.text.startsWith("$") && words[k + 1]?.text === "=") {
			const value = words[k + 2];
			if (value === undefined || value.quoted || /^[$"'@{]/.test(value.text)) continue;
			k = k + 2;
		}
		const command = commandWord(words[k]?.text ?? "");
		// Listing shows names without reading files. In a shell, `type` says what a command is.
		if (command === "" || QUIET_COMMANDS.has(command) || LISTING_COMMANDS.has(command) || (command === "type" && !powershell)) continue;
		const reading = READING_COMMANDS.has(command);
		let first = k + 1;
		while (first < words.length && ASSIGNMENT_WORD.test(words[first]?.text ?? "")) first++;
		for (let j = first; j < words.length; j++) {
			const word = words[j];
			if (word === undefined) continue;
			const previous = words[j - 1]?.text ?? "";
			// A flag; the file after `>`; the value of a flag that names an output; the destination of a copy.
			if ((!word.quoted && isFlag(word.text)) || word.output || (isFlag(previous) && isOutputWord(previous)) || (WRITES_LAST.has(command) && j === words.length - 1 && words.length - first > 1)) continue;
			if (!hasVariable(word.text)) continue;
			const folded = foldShellWord(word.text, state, powershell);
			if (!folded.pattern.includes("{")) {
				// Every variable was filled in, so the name is written out after all.
				for (const hit of referencesIn(folded.pattern, exts, paths)) out.refs.push({ ...hit, index: segment.start, folder: false });
				continue;
			}
			const dynamic = folded.atoms.filter((atom) => !POSITIONAL.test(atom));
			if (dynamic.length === 0) continue;
			// A variable is worth a report when it stands in a path, is named like a file, or goes to a command that reads.
			const pathLike = folded.pattern.includes("/") || /\.\w{1,6}([.{]|$)/.test(folded.pattern) || dynamic.length > 1;
			if (!(pathLike || dynamic.some((atom) => FILE_NAMED.test(atom)) || reading)) continue;
			out.unknown.push({
				index: segment.start,
				text: shorten(word.text),
				origin: dynamic.some((atom) => ENVIRONMENT.test(`$${atom}`.toLowerCase())) ? "environment" : "unknown",
			});
		}
	}
	return out;
}
