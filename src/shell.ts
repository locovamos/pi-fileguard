/**
 * Looks inside a shell command for the parts that can read files: the scripts it runs, code
 * passed inline, heredocs and encoded commands.
 *
 * This is a tolerant approximation of shell syntax, enough to find those pieces. What they
 * reference is the scanner's job (refs.ts).
 */

import { resolve } from "node:path";
import { isRegularFile } from "./paths.ts";
import { codeExtOf } from "./refs.ts";

export type ShellFlavor = "posix" | "powershell";

export interface ShellWord {
	/** The word with quotes removed. */
	text: string;
	/** True when the whole word was one quoted string. */
	quoted: boolean;
	/** True for a file that is written: the word after `>` or `>>`. */
	output?: boolean;
}

export interface ShellSegment {
	words: ShellWord[];
	/** The working directory of this command, after the `cd` commands before it. */
	cwd: string;
	/** Range of the segment in the command text. */
	start: number;
	end: number;
}

/** Code that is about to run or be written, and that does not come from a file yet. */
export interface InlineCode {
	code: string;
	/** The interpreter that runs the code. */
	interpreter: string;
	/** A code file the text is written to, as in `cat > analyze.py <<EOF`. */
	target?: string;
}

/** A script file that a command runs. */
export interface ScriptRun {
	/** The path as written on the command line. */
	path: string;
	/** The interpreter that runs it, or `direct` when the script is run by itself. */
	interpreter: string;
	/** The directory the path is relative to. */
	cwd: string;
}

export interface ShellAnalysis {
	/** The command with heredoc and here-string bodies blanked out. Same length as the command. */
	masked: string;
	segments: ShellSegment[];
	/** Heredoc and here-string bodies. */
	heredocs: InlineCode[];
	inline: InlineCode[];
	encoded: InlineCode[];
	scripts: ScriptRun[];
}

export interface ShellOptions {
	flavor: ShellFlavor;
	cwd: string;
	codeExtensions: ReadonlySet<string>;
}

type Runs = Pick<ShellAnalysis, "inline" | "encoded" | "scripts">;

/** Command names that run a program from a file or from an argument. */
const INTERPRETERS = new Set([
	"python", "pythonw", "py", "node", "bun", "deno", "tsx", "ts-node", "ruby", "perl", "php", "r", "rscript", "julia",
	"lua", "luajit", "bash", "sh", "zsh", "dash", "ksh", "fish", "source", ".", "pwsh", "powershell", "eval", "osascript",
	"go", "swift", "kotlin", "kts", "scala", "groovy", "octave", "matlab", "stata",
]);

/** Interpreters whose script does not need a file extension: `bash ./scripts/run`. */
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish", "source", "."]);

/** Words that start a command without being its name. */
export const LEADING_WORDS = new Set(["then", "do", "else", "elif", "!", "time", "{", "}"]);

/** Commands that change the working directory for the commands after them. */
const CD_COMMANDS = new Set(["cd", "chdir", "set-location", "sl", "pushd"]);

/** Programs that read SQL from their input. */
const SQL_CLIENTS = new Set(["mysql", "psql", "sqlite3", "sqlcmd", "duckdb", "clickhouse", "clickhouse-client"]);

/** Flags whose value is code. */
const INLINE_FLAGS = new Set(["-c", "-e", "--eval", "--command", "-command", "-cmd", "--execute", "--expression", "--eval-command"]);
const INLINE_FLAGS_NODE = new Set(["-p", "--print"]);
const NODE_FAMILY = /^(node|bun|deno|tsx|ts-node)$/;

/** PowerShell flags whose value is a UTF-16 command encoded in base64. */
const ENCODED_FLAGS = new Set(["-enc", "-encodedcommand", "-e", "-ec"]);

interface Range {
	start: number;
	end: number;
}

function lineEnd(text: string, from: number): number {
	const i = text.indexOf("\n", from);
	return i < 0 ? text.length : i;
}

/** The command name of a word: its last path segment, without `.exe` and in lower case. */
function commandName(word: ShellWord | undefined): string {
	const parts = (word?.text ?? "").split(/[\\/]/);
	return (parts[parts.length - 1] ?? "").toLowerCase().replace(/\.(exe|cmd|bat|com)$/, "");
}

function interpreterOf(name: string): string | undefined {
	return INTERPRETERS.has(name) || /^python[\d.]*$/.test(name) ? name : undefined;
}

function isInlineFlag(interpreter: string, flag: string): boolean {
	if (SHELLS.has(interpreter) && /^-[a-z]*c[a-z]*$/.test(flag)) return true;
	if (INLINE_FLAGS_NODE.has(flag)) return NODE_FAMILY.test(interpreter);
	// In node and ruby, `-r` loads a module; in php it is code.
	if (flag === "-r") return interpreter === "php";
	return INLINE_FLAGS.has(flag);
}

/** Decodes the payload of PowerShell's `-EncodedCommand`. Text that is not base64 is returned as is. */
function decodeEncoded(payload: string): string {
	const compact = payload.replace(/\s+/g, "");
	if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return payload;
	const decoded = Buffer.from(compact, "base64").toString("utf16le");
	return /[\u0000-\u0008\u000e-\u001f]/.test(decoded) ? payload : decoded;
}

/**
 * Marks the characters that sit inside quotes and comments, so that heredoc operators and
 * here-strings are only recognised in code.
 */
function maskQuoted(text: string, flavor: ShellFlavor): Uint8Array {
	const mask = new Uint8Array(text.length);
	const n = text.length;
	const mark = (from: number, to: number) => {
		for (let k = from; k < to; k++) mask[k] = 1;
	};
	let state: "none" | "single" | "double" = "none";
	for (let i = 0; i < n; i++) {
		const c = text[i];
		if (state === "none") {
			if (c === "'" || c === '"') {
				state = c === "'" ? "single" : "double";
				mask[i] = 1;
			} else if (c === "#" && (i === 0 || /[\s;&|({]/.test(text[i - 1]))) {
				const end = lineEnd(text, i);
				mark(i, end);
				i = end - 1;
			} else if (flavor === "powershell" && c === "<" && text[i + 1] === "#") {
				const close = text.indexOf("#>", i + 2);
				const end = close < 0 ? n : close + 2;
				mark(i, end);
				i = end - 1;
			} else if (flavor === "powershell" && c === "`" && i + 1 < n) {
				mark(i, i + 2);
				i++;
			}
			continue;
		}
		mask[i] = 1;
		const escape = state === "double" ? (flavor === "posix" ? "\\" : "`") : null;
		if (escape !== null && c === escape && i + 1 < n) {
			mask[++i] = 1;
		} else if (c === (state === "single" ? "'" : '"')) {
			state = "none";
		}
	}
	return mask;
}

/** PowerShell here-strings: `@'` or `@"` after `=` or a separator at the end of a line, closed by a line holding `'@` or `"@`. */
function findHereStrings(text: string, masked: Uint8Array): Range[] {
	const bodies: Range[] = [];
	for (const match of text.matchAll(/(^|[\s(,=;])@(['"])[ \t]*\r?\n/g)) {
		if (masked[match.index + match[0].indexOf("@")]) continue;
		const start = match.index + match[0].length;
		const closer = new RegExp("^" + match[2] + "@[ \\t]*(?=\\r?\\n|$)", "m").exec(text.slice(start));
		bodies.push({ start, end: closer ? start + closer.index : text.length });
	}
	return bodies;
}

interface Heredoc extends Range {
	/** Offset of the `<<TAG` operator, to find the command that opens the heredoc. */
	operator: number;
	/** The delimiter, which also appears as a word of the opening command. */
	tag: string;
}

/** POSIX heredocs: `<<EOF`, `<<-'EOF'` and their bodies. */
function findHeredocs(text: string, masked: Uint8Array): Heredoc[] {
	const found: Heredoc[] = [];
	for (const match of text.matchAll(/<<-?[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/g)) {
		if (masked[match.index]) continue;
		const lineFeed = text.indexOf("\n", match.index + match[0].length);
		if (lineFeed < 0) continue;
		const start = lineFeed + 1;
		const indented = match[0].startsWith("<<-");
		const closer = new RegExp("^" + (indented ? "[ \\t]*" : "") + match[2] + "[ \\t]*(?=\\r?\\n|$)", "m").exec(text.slice(start));
		found.push({ operator: match.index, tag: match[2], start, end: closer ? start + closer.index : text.length });
	}
	return found;
}

function isSpace(c: string): boolean {
	return c === " " || c === "\t" || c === "\r";
}

function endsSegment(c: string, flavor: ShellFlavor): boolean {
	return c === "\n" || c === ";" || c === "&" || c === "|" || c === "(" || c === ")" || (c === "`" && flavor === "posix");
}

/** Splits the command into simple commands and their words. Blank characters count as spaces. */
function tokenize(text: string, blank: Uint8Array, flavor: ShellFlavor): ShellSegment[] {
	const segments: ShellSegment[] = [];
	const n = text.length;
	let words: ShellWord[] = [];
	let start = 0;
	/** Set by `>` until the next word, which is the file that is written. */
	let writesFile = false;
	const flush = (end: number) => {
		if (words.length > 0) segments.push({ words, cwd: "", start, end });
		words = [];
		writesFile = false;
	};
	let i = 0;
	while (i < n) {
		const c = text[i];
		if (blank[i] || isSpace(c)) {
			i++;
			continue;
		}
		// A backslash before a newline continues the line.
		if (c === "\\" && flavor === "posix" && text[i + 1] === "\n") {
			i += 2;
			continue;
		}
		// Redirection operators end a word without ending the command.
			if (c === "<" || c === ">") {
				if (flavor === "powershell" && c === "<" && text[i + 1] === "#") {
					const close = text.indexOf("#>", i + 2);
					i = close < 0 ? n : close + 2;
					continue;
				}
				writesFile = c === ">";
				i++;
				continue;
			}
		if (endsSegment(c, flavor)) {
			i++;
			if ((c === "&" || c === "|" || c === ";") && text[i] === c) i++;
			flush(i);
			start = i;
			continue;
		}
		if (c === "#" && (i === 0 || /[\s;&|({]/.test(text[i - 1]))) {
			i = lineEnd(text, i);
			continue;
		}

		let out = "";
		let quoted = true;
		let any = false;
		while (i < n && !blank[i] && !isSpace(text[i]) && text[i] !== "<" && text[i] !== ">" && !endsSegment(text[i], flavor)) {
			const ch = text[i];
			if (ch === "'") {
				const close = text.indexOf("'", i + 1);
				out += text.slice(i + 1, close < 0 ? n : close);
				i = close < 0 ? n : close + 1;
			} else if (ch === '"') {
				i++;
				while (i < n && text[i] !== '"' && text[i] !== "\n") {
					const escape = flavor === "posix" ? "\\" : "`";
					const next = text[i + 1];
					if (text[i] === escape && next !== undefined) {
						if (next !== "\n") out += flavor === "posix" && !/["\\$`]/.test(next) ? "\\" + next : next;
						i += 2;
						continue;
					}
					out += text[i++];
				}
				if (text[i] === '"') i++;
			} else {
				// Outside quotes a backslash escapes the next character.
				if (ch === "\\" && flavor === "posix" && text[i + 1] !== undefined) {
					if (text[i + 1] === "\n") {
						i += 2;
						continue;
					}
					out += text[++i];
				} else {
					out += ch;
				}
				quoted = false;
				i++;
			}
			any = true;
		}
		if (any) {
			words.push(writesFile ? { text: out, quoted, output: true } : { text: out, quoted });
			writesFile = false;
		}
	}
	flush(n);
	return segments;
}

/** Records what one command runs. */
function collectRuns(segment: ShellSegment, options: ShellOptions, out: Runs): void {
	const { words } = segment;
	let first = 0;
	while (first < words.length && LEADING_WORDS.has(words[first].text)) first++;
	if (first >= words.length) return;

	const head = words[first];
	if (!head.text.startsWith("-") && options.codeExtensions.has(codeExtOf(head.text))) {
		out.scripts.push({ path: head.text, interpreter: "direct", cwd: segment.cwd });
	}

	for (let k = first; k < words.length; k++) {
		const name = interpreterOf(commandName(words[k]));
		if (!name) continue;
		// `eval` is the shell's own command, unless an interpreter such as deno has a subcommand of that name.
		if (name === "eval" && (k === first || !interpreterOf(commandName(words[k - 1])))) {
			const code = words.slice(k + 1).map((word) => word.text).join(" ");
			if (code) out.inline.push({ code, interpreter: "sh" });
			continue;
		}
		for (let j = k + 1; j < words.length; j++) {
			const word = words[j];
			if (!word.quoted && word.text.startsWith("-") && word.text !== "-") {
				const equals = word.text.indexOf("=");
				const flag = (equals > 0 ? word.text.slice(0, equals) : word.text).toLowerCase();
				const next = words[j + 1];
				const takesNext = equals < 0 && next !== undefined && (next.quoted || !next.text.startsWith("-"));
				const value = equals > 0 ? word.text.slice(equals + 1) : takesNext ? next.text : undefined;
				if (value === undefined) continue;
				const isShell = name === "pwsh" || name === "powershell";
				if (isShell && ENCODED_FLAGS.has(flag)) {
					out.encoded.push({ code: decodeEncoded(value), interpreter: name });
					if (takesNext) j++;
				} else if (isInlineFlag(name, flag)) {
					out.inline.push({ code: value, interpreter: name });
					if (takesNext) j++;
				}
				continue;
			}
			if (options.codeExtensions.has(codeExtOf(word.text))) {
				out.scripts.push({ path: word.text, interpreter: name, cwd: segment.cwd });
			} else if (SHELLS.has(name) && isRegularFile(resolve(segment.cwd, word.text))) {
				out.scripts.push({ path: word.text, interpreter: name, cwd: segment.cwd });
			} else if (name === "deno" && word.text === "eval" && words[j + 1] !== undefined) {
				out.inline.push({ code: words[j + 1].text, interpreter: name });
				j++;
			}
		}
	}
}

/** Analyzes a command line. */
export function analyzeShell(command: string, options: ShellOptions): ShellAnalysis {
	const masked = maskQuoted(command, options.flavor);
	const blank = new Uint8Array(command.length);
	const bodies: Range[] = [];
	const heredocOpeners: Heredoc[] = [];

	for (const body of options.flavor === "powershell" ? findHereStrings(command, masked) : []) bodies.push(body);
	for (const heredoc of options.flavor === "posix" ? findHeredocs(command, masked) : []) {
		bodies.push(heredoc);
		heredocOpeners.push(heredoc);
	}
	for (const body of bodies) {
		for (let i = body.start; i < body.end; i++) {
			if (command[i] !== "\n") blank[i] = 1;
		}
	}

	// Build once; joining is linear where concatenation in a loop is not.
	const withoutBodies = bodies.length === 0 ? command : Array.from(command, (c, i) => (blank[i] ? " " : c)).join("");
	const segments = tokenize(withoutBodies, blank, options.flavor);

	let cwd = options.cwd;
	for (const segment of segments) {
		segment.cwd = cwd;
		const target = segment.words[1];
		if (CD_COMMANDS.has(commandName(segment.words[0])) && target !== undefined && !target.text.startsWith("-")) {
			cwd = resolve(cwd, target.text);
		}
	}

	const out: ShellAnalysis = { masked: withoutBodies, segments, heredocs: [], inline: [], encoded: [], scripts: [] };
	for (const segment of segments) collectRuns(segment, options, out);

	// Here-strings are PowerShell code. A heredoc is code when an interpreter reads it, when it is
	// written to a code file, or when a database client reads it; otherwise it is data.
	for (let i = 0; i < bodies.length - heredocOpeners.length; i++) {
		out.heredocs.push({ code: command.slice(bodies[i].start, bodies[i].end), interpreter: "powershell" });
	}
	for (const heredoc of heredocOpeners) {
		const segment = segments.find((candidate) => candidate.start <= heredoc.operator && heredoc.operator < candidate.end);
		const words = (segment?.words ?? []).filter((word) => word.text !== heredoc.tag);
		const interpreter = words.map((word) => interpreterOf(commandName(word))).find((name) => name !== undefined);
		const target = words.find((word) => options.codeExtensions.has(codeExtOf(word.text)));
		const language = interpreter ?? (target ? "direct" : SQL_CLIENTS.has(commandName(words[0])) ? "sql" : undefined);
		if (language) {
			out.heredocs.push({
				code: command.slice(heredoc.start, heredoc.end),
				interpreter: language,
				target: target?.text,
			});
		}
	}
	return out;
}
