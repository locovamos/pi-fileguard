/**
 * Decides what to do with a tool call: collect the protected files it touches, block right away
 * when one of them is never to be read, drop the ones the user already allowed, and ask about
 * the rest.
 *
 * The class does not depend on Pi. `index.ts` adapts Pi's context to `GuardHost`, which also
 * makes the decisions testable without a session.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { isPathRule, protectedExtOf, type FileGuardConfig } from "./config.ts";
import { findLocalImports } from "./imports.ts";
import { findRuntimeNames, shellRuntimeNames } from "./names.ts";
import {
	canonicalPath,
	expandGlob,
	expandHome,
	findFiles,
	globToRegExp,
	isDirectory,
	isRegularFile,
	matchesPattern,
	toDisplay,
	toPosix,
} from "./paths.ts";
import {
	findReferences,
	FALLBACK_PROFILE,
	hasGlobChars,
	lineNumberAt,
	profileForFile,
	profileForInterpreter,
	PROFILES,
	type LanguageProfile,
} from "./refs.ts";
import { analyzeShell, type InlineCode, type ScriptRun, type ShellFlavor } from "./shell.ts";

export interface GuardHost {
	cwd: string;
	/** Pi's run mode: `tui`, `rpc`, `json` or `print`. */
	mode: string;
	/** Whether a dialog can be shown. */
	hasUI: boolean;
	select(title: string, options: string[]): Promise<string | undefined>;
	notify(message: string, type?: "info" | "warning" | "error"): void;
	/** Draws the user's attention to a prompt: bell, desktop notification. */
	alert(title: string): void;
	/** Reports a problem with the guard itself. */
	report(message: string): void;
}

export interface GuardDecision {
	action: "allow" | "block";
	/** Shown to the model when the call is blocked. */
	reason?: string;
}

export type ToolInput = Record<string, unknown>;

export const ALLOW_ONCE = "Allow once";
export const ALLOW_SESSION = "Allow for this session";
export const BLOCK = "Block";
const OPTIONS = [ALLOW_ONCE, ALLOW_SESSION, BLOCK];

/** How much protection a rule gives. When several rules cover one file, the strictest counts. */
type Level = "notify" | "ask" | "deny";
const RANK: Record<Level, number> = { notify: 1, ask: 2, deny: 3 };

const ALLOW: GuardDecision = { action: "allow" };
const NOTHING: Collected = { action: "", refs: [] };
/** Marks a path in the remembered approvals whose file may be changed in this session, not only read. */
const CHANGE = "change:";
/** Tools whose calls are inspected. */
const HANDLED_TOOLS = new Set(["write", "edit", "read", "grep", "bash", "powershell"]);
/** Files listed in one prompt. */
const MAX_LISTED = 8;
/** Files a glob is expanded to. */
const GLOB_LIMIT = 50;
/** Scripts larger than this are not read. */
const MAX_SCRIPT_BYTES = 20 * 1024 * 1024;
const LINE_WIDTH = 110;
/** Reads with names built at run time that one message lists. */
const MAX_RUNTIME_LISTED = 4;
/** How a read with a name built at run time is described, by where the name comes from. */
const ORIGIN_TEXT: Record<string, string> = {
	environment: "name from an environment variable",
	input: "name typed in at run time",
	unknown: "name built at run time",
	listing: "lists a folder the code does not name",
};

/** The protected files of a call, as a list for a message. */
const names = (findings: Finding[]): string => findings.map((finding) => finding.display).join(", ");
/** Reads with names built at run time, with where they are: `line 3 (open(folder + "/" + name))`. */
const reads = (findings: Finding[]): string => findings.map((finding) => `${finding.sources[0]} (${finding.display})`).join(", ");

/** What a call would do to the files it is blocked for: `read A`, `change B`, `read A and change B`. */
const touches = (findings: Finding[]): string => {
	const read = findings.filter((finding) => !finding.overwrite);
	const change = findings.filter((finding) => finding.overwrite);
	return [
		...(read.length > 0 ? [`read ${names(read)}`] : []),
		...(change.length > 0 ? [`change ${names(change)}`] : []),
	].join(" and ");
};

/** `read`, `change` or `read and change`: what a call would do to the files of one message. */
const verbs = (findings: Finding[]): string => {
	const read = findings.some((finding) => !finding.overwrite);
	const change = findings.some((finding) => finding.overwrite);
	return read && change ? "read and change" : change ? "change" : "read";
};

/** A name found in code or in a command, before it is resolved to a file. */
interface RawRef {
	ref: string;
	/** Where it was found: `analyze.py:3`, `command`, `read`. */
	source: string;
	/** Directories the name may be relative to, most likely first. */
	baseDirs: string[];
	/** The name is a path as written, even when it contains characters that globs use. */
	literal?: boolean;
	/** Only a file that is never to be read counts for this name, because asking is off here. */
	denyOnly?: boolean;
	/** The name is a folder, and the call reads whatever is in it. */
	folder?: boolean;
	/** The name was put together from pieces the code does not show, as in `private/{name}`. */
	built?: boolean;
	/** The name is a dot and more with no folder before it, as `.env`; it counts only when the file is there. */
	lone?: boolean;
	/** The call replaces the file's content instead of reading it: the target of `write`, `> sales.csv`, `to_csv("sales.csv")`. */
	overwrite?: boolean;
}

/** A read whose name the code builds at run time, so that no file can be named for it. */
interface RawRuntime {
	/** The read as written: `open(folder + "/" + name)`, `$file`. */
	text: string;
	origin: string;
	source: string;
}

/** What a tool call is about, and the protected names in it. */
interface Collected {
	/**
	 * The first line of the prompt: what the call is about. It is given the files listed under
	 * it, since what the call does to them may only be known then.
	 */
	action: string | ((listed: Finding[]) => string);
	/** A second line under the action, such as the command that was typed. */
	detail?: string;
	/** What the call is about, for messages: `x.py`, `this command`. */
	subject?: string;
	/** Added to the message the model gets when the user blocks the call. */
	advice?: string;
	/** The heading to show when the only things to ask about are names built at run time. */
	runtimeAction?: string;
	refs: RawRef[];
	unknown?: RawRuntime[];
}

/** A protected file (or pattern) that a tool call touches. */
interface Finding {
	/** Identity used by the allow list and by remembered approvals. */
	key: string;
	/** Absolute path; for a pattern, the absolute pattern. */
	canonical: string;
	display: string;
	level: Level;
	/** The rule that covers the file, as the user wrote it: `csv` or `private/**`. */
	rule: string;
	sources: string[];
	/** A glob that is shown by its name. */
	pattern: boolean;
	/** The path does not exist. */
	missing: boolean;
	/** Not a file that can be named: a read whose name the code builds at run time. */
	runtime?: boolean;
	/** The call would replace the file's content, not only read it. */
	overwrite?: boolean;
}

/** What covers a file: how much protection a rule gives, and the rule as the user wrote it. */
interface Covered {
	level: Level;
	rule: string;
}

/**
 * The rules of one list of protected files: file types, and path rules resolved against the
 * working directory.
 */
class Rules {
	readonly types: string[] = [];
	readonly patterns: string[] = [];
	private readonly written = new Map<string, string>();

	constructor(entries: readonly string[], cwd: string) {
		const types = new Set<string>();
		for (const entry of entries) {
			if (isPathRule(entry)) {
				const pattern = toPosix(resolve(cwd, expandHome(entry)));
				this.patterns.push(pattern);
				this.written.set(pattern, entry);
			} else types.add(entry.toLowerCase());
		}
		// The longest type first, so that `a.csv.gz` counts as one file of type `csv.gz` when both are listed.
		this.types = [...types].sort((a, b) => b.length - a.length);
	}

	get empty(): boolean {
		return this.types.length === 0 && this.patterns.length === 0;
	}

	/** The file type of `path` when one of this rule's types ends it. */
	typeOf(path: string): string | undefined {
		return protectedExtOf(path, this.types);
	}

	/** The rule, as the user wrote it, whose pattern covers a canonical path. */
	matching(canonical: string): string | undefined {
		for (const pattern of this.patterns) if (matchesPattern(pattern, canonical)) return this.written.get(pattern) ?? pattern;
		return undefined;
	}
}

function text(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function truncate(value: string, width: number): string {
	return value.length > width ? value.slice(0, width - 1) + "…" : value;
}

/** The first line of a command, shortened, with a note when there is more. */
function firstLine(value: string): string {
	const line = value.split("\n").find((candidate) => candidate.trim() !== "") ?? "";
	return truncate(value.trim().includes("\n") ? `${line.trim()} …` : line.trim(), 100);
}

function readText(path: string): string | undefined {
	try {
		if (statSync(path).size > MAX_SCRIPT_BYTES) return undefined;
		return readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
}

/** The first line of the prompt, for the files listed under it. */
function actionOf(collected: Collected, listed: Finding[]): string {
	return typeof collected.action === "function" ? collected.action(listed) : collected.action;
}

/** The prompt the user sees. */
export function buildTitle(collected: Collected, findings: Finding[]): string {
	const lines = [truncate(actionOf(collected, findings), LINE_WIDTH)];
	if (collected.detail) lines.push(truncate(`  ${collected.detail}`, LINE_WIDTH));
	for (const finding of findings.slice(0, MAX_LISTED)) {
		let line = `  * ${finding.display}  (${finding.rule}`;
		if (finding.pattern) line += finding.missing ? ", pattern with no match yet" : ", pattern";
		else if (finding.missing) line += ", not found";
		line += ")";
		if (finding.sources.length > 0) {
			// The heading already says that `write` and `edit` replace the file.
			const own = finding.sources.length === 1 && (finding.sources[0] === "write" || finding.sources[0] === "edit");
			line += `  - ${finding.sources.slice(0, 2).join(", ")}${finding.overwrite && !own ? ", overwritten" : ""}`;
		}
		lines.push(truncate(line, LINE_WIDTH));
	}
	if (findings.length > MAX_LISTED) lines.push(`  * and ${findings.length - MAX_LISTED} more`);
	return lines.join("\n");
}

export class FileGuard {
	private config: FileGuardConfig;
	private cwd: string;
	private ask = new Rules([], ".");
	private notify = new Rules([], ".");
	private deny = new Rules([], ".");
	/** Every protected file type, for the scanner. */
	private protectedExts: string[] = [];
	private codeExts = new Set<string>();
	private allowPatterns: string[] = [];
	private readonly approved = new Set<string>();

	constructor(config: FileGuardConfig, cwd: string) {
		this.config = config;
		this.cwd = cwd;
		this.refresh();
	}

	setConfig(config: FileGuardConfig): void {
		this.config = config;
		this.refresh();
	}

	setCwd(cwd: string): void {
		this.cwd = cwd;
		this.refresh();
	}

	private refresh(): void {
		this.ask = new Rules(this.config.ask, this.cwd);
		this.notify = new Rules(this.config.notify, this.cwd);
		this.deny = new Rules(this.config.deny, this.cwd);
		this.protectedExts = [...new Set([...this.deny.types, ...this.ask.types, ...this.notify.types])];
		this.codeExts = new Set(this.config.codeExtensions.map((ext) => ext.toLowerCase()));
		this.allowPatterns = this.config.allow.map((pattern) => toPosix(resolve(this.cwd, expandHome(pattern))));
	}

	/** Whether a path rule exists, which makes the scanner report names of every file type. */
	private get usesPaths(): boolean {
		return this.ask.patterns.length + this.notify.patterns.length + this.deny.patterns.length > 0;
	}

	private get hasDeny(): boolean {
		return !this.deny.empty;
	}

	/** Paths approved for this session. */
	approvals(): string[] {
		return [...this.approved];
	}

	/** Restores approvals, for example after the session is reloaded or resumed. */
	restoreApprovals(paths: string[]): void {
		this.approved.clear();
		for (const path of paths) this.approved.add(path);
	}

	/** Forgets the approvals given in this session. Returns how many there were. */
	forgetApprovals(): number {
		const count = this.approved.size;
		this.approved.clear();
		return count;
	}

	/** Inspects a tool call and asks the user when needed. */
	async inspect(toolName: string, input: ToolInput, host: GuardHost): Promise<GuardDecision> {
		if (!this.config.enabled || !HANDLED_TOOLS.has(toolName)) return ALLOW;
		const shell = toolName === "bash" || toolName === "powershell";
		// Switching shell commands off ends the asking, not the files that are never to be read.
		if (shell && this.config.shell === "off" && !this.hasDeny) return ALLOW;
		try {
			const collected = this.collect(toolName, input);
			const files = this.resolve(collected.refs);
			const runtime = this.runtimeFindings(collected, files);
			const findings = [...files, ...runtime.listed];
			// What the user set never to be read is blocked without asking, whatever else would allow it.
			const denied = findings.filter((finding) => finding.level === "deny");
			if (denied.length > 0) {
				const filesDenied = denied.filter((finding) => !finding.runtime);
				const builtDenied = denied.filter((finding) => finding.runtime);
				const change = filesDenied.some((finding) => finding.overwrite);
				host.notify(
					`FileGuard blocked this ${toolName} call: ${[
						filesDenied.length > 0 ? `it would ${touches(filesDenied)}` : "",
						builtDenied.length > 0 ? `its code reads files whose names are built at run time (${reads(builtDenied)})` : "",
					]
						.filter(Boolean)
						.join(", and ")}.`,
					"warning",
				);
				return {
					action: "block",
					reason: [
						filesDenied.length > 0
							? `FileGuard: the user has set that ${names(filesDenied)} must never be read${change ? " or changed" : ""}. ` +
								`Do not try to ${change ? "reach or change these files" : "reach these files"} another way (renaming, copying, linking, another tool or a shell command), ` +
								`and do not guess at other files in a folder that is off limits. Ask the user to change the rule with /fileguard if they want ${change ? "this" : "this read"}.`
							: "",
						builtDenied.length > 0
							? "FileGuard: the user has set that code which reads files whose names are not written in the code is not allowed, " +
								`and this call has such reads (${reads(builtDenied)}). ` +
								"Write the file names in the code, or ask the user to change the setting with /fileguard runtime if they want this call."
							: "",
					]
						.filter(Boolean)
						.join(" "),
				};
			}
			if (runtime.note !== undefined) host.notify(runtime.note, "warning");
			const visible = findings.filter((finding) => !this.isAllowed(finding));
			const ask = visible.filter((finding) => finding.level === "ask");
			const notes = visible.filter((finding) => finding.level === "notify");
			if (notes.length > 0) {
				host.notify(`FileGuard: ${actionOf(collected, notes)} ${names(notes)}`, "warning");
			}
			if (ask.length === 0) return ALLOW;

			const listed = names(ask);
			if (!host.hasUI) {
				if (this.config.noUi === "allow") return ALLOW;
				return {
					action: "block",
					reason:
						`FileGuard blocked this ${toolName} call because Pi has no window to ask in. ` +
						`It would ${verbs(ask)} protected file(s): ${listed}. To let it through, add their paths to "allow" in fileguard.json, ` +
						'set "noUi" to "allow" there, or start Pi with PI_FILEGUARD=off.',
				};
			}

			// When only names built at run time are asked about, the heading says so.
			const shown = ask.every((finding) => finding.runtime) ? { ...collected, action: collected.runtimeAction ?? actionOf(collected, ask) } : { ...collected, action: actionOf(collected, ask) };
			const title = buildTitle(shown, ask);
			host.alert(title);
			const choice = await host.select(title, [...OPTIONS]);
			if (choice === ALLOW_ONCE) return ALLOW;
			if (choice === ALLOW_SESSION) {
				// Allowance to read a file is not allowance to change it, so that is remembered apart.
				for (const finding of ask) this.approved.add((finding.overwrite ? CHANGE : "") + finding.key);
				return ALLOW;
			}
			const advice = collected.advice ? ` ${collected.advice}` : "";
			const named = ask.filter((finding) => !finding.runtime);
			return {
				action: "block",
				reason: [
					named.length > 0
						? `FileGuard: the user did not allow this call. It would ${verbs(named)} protected file(s): ${names(named)}. ` +
							`Do not try to ${named.some((finding) => finding.overwrite) ? "reach or change these files" : "reach these files"} another way (renaming, copying, linking, another tool or a shell command). ` +
							"Ask the user how to proceed; they can allow a path with /fileguard allow <path>."
						: "",
					ask.some((finding) => finding.runtime)
						? "FileGuard: the user did not allow this call. Its code reads files whose names are built at run time, " +
							`so FileGuard cannot tell which files: ${reads(ask.filter((finding) => finding.runtime))}. ` +
							"Write the file names in the code, or ask the user whether they want this call."
						: "",
				]
					.filter(Boolean)
					.join(" ") + advice,
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			host.report(`FileGuard could not inspect the ${toolName} call and blocked it: ${message}`);
			return {
				action: "block",
				reason:
					`FileGuard could not inspect this call (${message}) and blocked it to be safe. ` +
					"If this keeps happening, pause the guard with /fileguard off.",
			};
		}
	}

	/** Finds the protected names a tool call touches. */
	private collect(toolName: string, input: ToolInput): Collected {
		switch (toolName) {
			case "write":
				return this.collectWrite(input);
			case "edit":
				return this.collectEdit(input);
			case "read":
				return this.collectRead(input);
			case "grep":
				return this.collectGrep(input);
			default:
				return this.collectShell(toolName, input);
		}
	}

	private collectWrite(input: ToolInput): Collected {
		const path = text(input.path);
		const content = text(input.content);
		if (path === undefined || content === undefined) return NOTHING;
		const target = resolve(this.cwd, path);
		const file = toDisplay(target, this.cwd);
		// Writing over a protected file asks like reading it. The file itself is judged before what
		// the new content would read.
		const own = this.overwritten(target, "write");
		const profile = profileForFile(path, this.codeExts);
		if (!profile) return own ? { action: "Pi wants to overwrite this protected file:", subject: file, refs: [own] } : NOTHING;
		const scanned = this.code(content, profile, [this.cwd, dirname(target)], false, (index) => `line ${lineNumberAt(content, index)}`);
		const ownKey = own ? canonicalPath(target) : undefined;
		return {
			// What the code does to the files it names is known once they are found.
			action: (listed) => {
				const code = listed.filter((finding) => finding.key !== ownKey);
				const what = code.length === 0 ? "" : `. The code ${code.some((finding) => finding.overwrite) ? "uses" : "reads"}:`;
				return own ? `Pi wants to overwrite this protected file${what}` : `Pi wants to write ${file}${what}`;
			},
			subject: file,
			runtimeAction: `Pi wants to write ${file}. The code reads files whose names are built at run time:`,
			// The file itself comes first, then what its code touches.
			refs: [...(own ? [own] : []), ...scanned.refs],
			unknown: scanned.unknown,
		};
	}

	/**
	 * The file a `write` or `edit` call would replace, when a rule covers it and it is there. A file
	 * that does not exist yet is new, and nothing in it can be lost.
	 */
	private overwritten(target: string, source: "write" | "edit"): RawRef | undefined {
		if (!isRegularFile(target)) return undefined;
		const rule = this.ruleOf(target);
		if (rule === undefined) return undefined;
		// With the asking switched off, only a file that is never to be read still counts.
		const denyOnly = !this.config.overwrites;
		if (denyOnly && rule.level !== "deny") return undefined;
		return { ref: target, source, baseDirs: [this.cwd], denyOnly, overwrite: true };
	}

	/** A name the scanner reported, as a reference to resolve. */
	private reference(hit: { ref: string; lone?: boolean; write?: boolean }, source: string, baseDirs: string[], denyOnly: boolean): RawRef {
		const overwrite = hit.write === true;
		return {
			ref: hit.ref,
			source,
			baseDirs,
			denyOnly: denyOnly || (overwrite && !this.config.overwrites),
			lone: hit.lone,
			...(overwrite ? { overwrite: true } : {}),
		};
	}

	/** The protected names in a piece of code, and the reads whose names the code builds at run time. */
	private code(
		content: string,
		profile: LanguageProfile,
		baseDirs: string[],
		denyOnly: boolean,
		at: (index: number) => string,
	): { refs: RawRef[]; unknown: RawRuntime[] } {
		const runtime = findRuntimeNames(content, this.protectedExts, profile, this.usesPaths);
		// A name that was followed through variables stands for the literals it was made of.
		const hits = findReferences(content, this.protectedExts, profile, this.usesPaths, true).filter(
			(hit) => !runtime?.covered.some(([start, end]) => start <= hit.index && hit.index < end),
		);
		const found: Array<[number, RawRef]> = hits.map((hit) => [hit.index, this.reference(hit, at(hit.index), baseDirs, denyOnly)]);
		for (const hit of runtime?.refs ?? []) {
			found.push([hit.index, { ref: hit.ref, source: at(hit.index), baseDirs, denyOnly, folder: hit.folder, built: hit.ref.includes("{"), lone: hit.lone }]);
		}
		// From top to bottom, so that the places of one file are listed in the order they are read.
		found.sort((a, b) => a[0] - b[0]);
		return { refs: found.map(([, ref]) => ref), unknown: (runtime?.unknown ?? []).map((hit) => ({ text: hit.text, origin: hit.origin, source: at(hit.index) })) };
	}

	private collectEdit(input: ToolInput): Collected {
		const path = text(input.path);
		if (path === undefined) return NOTHING;
		const target = resolve(this.cwd, path);
		const file = toDisplay(target, this.cwd);
		// Pi is about to change this file; what the new lines would read comes after that.
		const own = this.overwritten(target, "edit");
		const profile = profileForFile(path, this.codeExts);
		if (!profile) return own ? { action: "Pi wants to edit this protected file:", subject: file, refs: [own] } : NOTHING;
		const single = (value: unknown) => {
			const edit = value as Record<string, unknown> | null;
			return edit !== null && typeof edit === "object" ? { oldText: text(edit.oldText), newText: text(edit.newText) } : undefined;
		};
		const edits = Array.isArray(input.edits) ? input.edits.map(single) : [single({ oldText: input.oldText, newText: input.newText })];
		const existing = readText(target);
		const refs: RawRef[] = [];
		const unknown: RawRuntime[] = [];
		for (const [index, edit] of edits.entries()) {
			if (edit?.newText === undefined) continue;
			// Report the line the edit lands on, when the replaced text can be found in the file.
			const position = existing !== undefined && edit.oldText ? existing.indexOf(edit.oldText) : -1;
			const baseLine = position >= 0 ? lineNumberAt(existing as string, position) - 1 : 0;
			const scanned = this.code(edit.newText, profile, [this.cwd, dirname(target)], false, (at) =>
				baseLine > 0 ? `line ${baseLine + lineNumberAt(edit.newText as string, at)}` : `edit ${index + 1}`,
			);
			refs.push(...scanned.refs);
			unknown.push(...scanned.unknown);
		}
		const ownKey = own ? canonicalPath(target) : undefined;
		return {
			// What the new lines do to the files they name is known once they are found.
			action: (listed) => {
				const code = listed.filter((finding) => finding.key !== ownKey);
				const what = code.length === 0 ? "" : `. The new code ${code.some((finding) => finding.overwrite) ? "uses" : "reads"}:`;
				return own ? `Pi wants to edit this protected file${what}` : `Pi wants to edit ${file}${what}`;
			},
			subject: file,
			runtimeAction: `Pi wants to edit ${file}. The new code reads files whose names are built at run time:`,
			refs: [...(own ? [own] : []), ...refs],
			unknown,
		};
	}

	private collectRead(input: ToolInput): Collected {
		const path = text(input.path);
		if (path === undefined) return NOTHING;
		// With direct reads left to Pi, only a file that is never to be read still counts.
		const denyOnly = !this.config.directReads;
		if (denyOnly && this.ruleOf(resolve(this.cwd, path))?.level !== "deny") return NOTHING;
		return { action: "Pi wants to read this protected file:", refs: [{ ref: path, source: "read", baseDirs: [this.cwd], denyOnly }] };
	}

	private collectGrep(input: ToolInput): Collected {
		const denyOnly = !this.config.directReads;
		const refs: RawRef[] = [];
		const path = text(input.path);
		// A path that is not a folder is one file, which ripgrep searches on its own.
		if (path !== undefined && !isDirectory(resolve(this.cwd, path))) refs.push({ ref: path, source: "grep", baseDirs: [this.cwd], denyOnly });
		// A glob such as `*.csv` or `*.{csv,tsv}` selects protected files. One that excludes (`!*.csv`)
		// is judged by the files it leaves, below.
		const glob = text(input.glob);
		const type = glob !== undefined && !glob.startsWith("!") && hasGlobChars(glob) ? this.typeInGlob(glob) : undefined;
		if (glob !== undefined && type !== undefined) refs.push({ ref: glob, source: "grep", baseDirs: [resolve(this.cwd, path ?? ".")], denyOnly });
		if (refs.length > 0) return { action: "Pi wants to search protected file(s) with grep:", refs };
		return this.collectFolderSearch(path, glob, denyOnly);
	}

	/** The protected file type a search glob selects, when it names one. */
	private typeInGlob(glob: string): string | undefined {
		return this.protectedExts.find((ext) => new RegExp(`(^|[^a-z0-9])${ext.replace(/\./g, "\\.")}(?![a-z0-9])`, "i").test(glob));
	}

	/**
	 * Whether a search with ripgrep's `--glob` would look inside a file. This follows the simple
	 * rules a search uses: a pattern with a slash is anchored at the folder being searched, one
	 * without matches the file name at any depth, and a leading `!` excludes.
	 */
	private selectedByGlob(glob: string | undefined, root: string, file: string): boolean {
		if (glob === undefined) return true;
		const negate = glob.startsWith("!");
		const pattern = glob.replace(/^!/, "").replace(/^(?:\.\/)+/, "");
		const matched = pattern.includes("/") ? matchesPattern(resolve(root, pattern), canonicalPath(file)) : globToRegExp(pattern).test(basename(file));
		return matched !== negate;
	}

	/**
	 * A search of a folder reads every text file in it, so it asks about the protected text files
	 * found there. Files that git ignores are counted too, since the guard does not read .gitignore;
	 * that can only make it ask more often.
	 */
	private collectFolderSearch(path: string | undefined, glob: string | undefined, denyOnly: boolean, search: typeof findFiles = findFiles): Collected {
		const root = resolve(this.cwd, path ?? ".");
		if (path !== undefined && !isDirectory(root)) return NOTHING;
		const here = canonicalPath(root) === canonicalPath(this.cwd);
		const detail = `Folder: ${here ? "(the project folder)" : toDisplay(root, this.cwd)}`;
		const found = search(
			root,
			(file) => {
				const rule = this.ruleOf(file);
				return rule !== undefined && (!denyOnly || rule.level === "deny") && this.selectedByGlob(glob, root, file);
			},
			{ limit: GLOB_LIMIT },
		);
		if (found.files.length === 0) {
			// Nothing was found. A folder that was not checked to the end may still hold a file that
			// is never to be read, so it is asked about even where asking is otherwise switched off.
			if (found.complete || (denyOnly && !this.hasDeny)) return NOTHING;
			// What is approved or allowed for the folder covers its searches.
			return {
				action: "Pi wants to search a folder that is too large to check for protected files:",
				detail,
				refs: [{ ref: root, source: "grep", baseDirs: [root], literal: true }],
			};
		}
		return {
			action: "Pi wants to search a folder that contains protected file(s):",
			detail,
			advice: "A search limited to other files, for example with the glob `*.py`, does not touch them.",
			refs: found.files.map((file) => ({ ref: file, source: "grep", baseDirs: [root], denyOnly })),
		};
	}

	private collectShell(toolName: string, input: ToolInput): Collected {
		const command = text(input.command);
		if (command === undefined) return NOTHING;
		const flavor: ShellFlavor = toolName === "powershell" ? "powershell" : "posix";
		const analysis = analyzeShell(command, { flavor, cwd: this.cwd, codeExtensions: this.codeExts });
		const profile = flavor === "powershell" ? PROFILES.powershell : PROFILES.shell;
		const refs: RawRef[] = [];
		const level = this.config.shell;

		// Every segment is scanned with the working directory its command runs in. Without `all`,
		// a plain command only gives away the files that are never to be read.
		if (level === "all" || this.hasDeny) {
			for (const segment of analysis.segments) {
				const piece = analysis.masked.slice(segment.start, segment.end);
				for (const hit of findReferences(piece, this.protectedExts, profile, this.usesPaths, true)) {
					refs.push(this.reference(hit, "command", [segment.cwd], level !== "all"));
				}
			}
		}
		const unknown: RawRuntime[] = [];
		// With the asking off, names built at run time are only worth a report when they block.
		const reportRuntime = level !== "off" || this.config.runtimeNames === "block";
		// A variable in the command itself: `cat "$dir/$name"`.
		if (level === "all" || this.config.runtimeNames === "block") {
			const runtime = shellRuntimeNames(analysis.segments, flavor, this.protectedExts, this.usesPaths);
			for (const hit of runtime.refs) {
				const where = analysis.segments.find((segment) => segment.start <= hit.index && hit.index < segment.end);
				refs.push({ ref: hit.ref, source: "command", baseDirs: [where?.cwd ?? this.cwd], denyOnly: level !== "all", built: hit.ref.includes("{"), lone: hit.lone });
			}
			if (reportRuntime) for (const hit of runtime.unknown) unknown.push({ text: hit.text, origin: hit.origin, source: "command" });
		}
		if (level !== "off" || this.hasDeny) {
			const blocks: Array<[InlineCode[], (block: InlineCode) => string]> = [
				[analysis.heredocs, (block) => `heredoc${block.target ? ` > ${block.target}` : ` (${block.interpreter})`}`],
				[analysis.inline, (block) => `inline code (${block.interpreter})`],
				[analysis.encoded, () => "encoded command"],
			];
			for (const [list, label] of blocks) {
				for (const block of list) {
					const language = block.target ? (profileForFile(block.target, this.codeExts) ?? FALLBACK_PROFILE) : profileForInterpreter("", block.interpreter, this.codeExts);
					const scanned = this.code(block.code, language, [this.cwd], level === "off", (index) =>
						label(block) + (block.code.includes("\n") ? `:${lineNumberAt(block.code, index)}` : ""),
					);
					refs.push(...scanned.refs);
					if (reportRuntime) unknown.push(...scanned.unknown);
				}
			}
			for (const script of analysis.scripts) {
				const scanned = this.scanScript(script, new Set(), 0, level === "off");
				refs.push(...scanned.refs);
				if (reportRuntime) unknown.push(...scanned.unknown);
			}
		}
		return {
			action: "Pi wants to run a command that uses protected file(s):",
			subject: "this command",
			runtimeAction: "Pi wants to run a command that uses files whose names are built at run time:",
			detail: `Command: ${firstLine(command)}`,
			refs,
			unknown,
		};
	}

	/** Reads a script that a command runs, and the local modules it imports. */
	private scanScript(script: ScriptRun, seen: Set<string>, depth: number, denyOnly: boolean): { refs: RawRef[]; unknown: RawRuntime[] } {
		const empty: { refs: RawRef[]; unknown: RawRuntime[] } = { refs: [], unknown: [] };
		const absolute = resolve(script.cwd, expandHome(script.path));
		const key = canonicalPath(absolute);
		if (seen.has(key)) return empty;
		seen.add(key);
		const content = readText(absolute);
		if (content === undefined) return empty;
		const profile = profileForInterpreter(absolute, script.interpreter, this.codeExts);
		const file = toDisplay(absolute, this.cwd);
		// A relative name in a script is relative to the folder the script runs in, as Python and
		// the shell see it, and not to the folder the script lies in.
		const baseDirs = [script.cwd, dirname(absolute)];
		const at = (index: number) => `${file}:${lineNumberAt(content, index)}`;
		let scanned: { refs: RawRef[]; unknown: RawRuntime[] };
		if (profile.syntax === "shell" || profile.syntax === "powershell") {
			// A shell script is read as a series of commands, whose variables are followed.
			const flavor: ShellFlavor = profile.syntax === "powershell" ? "powershell" : "posix";
			const analysis = analyzeShell(content, { flavor, cwd: script.cwd, codeExtensions: this.codeExts });
			const runtime = shellRuntimeNames(analysis.segments, flavor, this.protectedExts, this.usesPaths);
			scanned = {
				refs: findReferences(content, this.protectedExts, profile, this.usesPaths, true).map((hit) => this.reference(hit, at(hit.index), baseDirs, denyOnly)),
				unknown: runtime.unknown.map((hit) => ({ text: hit.text, origin: hit.origin, source: at(hit.index) })),
			};
			for (const hit of runtime.refs) {
				const where = analysis.segments.find((segment) => segment.start <= hit.index && hit.index < segment.end);
				scanned.refs.push({ ref: hit.ref, source: at(hit.index), baseDirs: [where?.cwd ?? script.cwd], denyOnly, built: hit.ref.includes("{"), lone: hit.lone });
			}
		} else scanned = this.code(content, profile, baseDirs, denyOnly, at);
		const { refs, unknown } = scanned;
		if (depth < this.config.followImports) {
			// Importing a module reads it, so the module counts as well.
			for (const imported of findLocalImports(content, absolute)) {
				refs.push({ ref: imported, source: `${file}: import`, baseDirs: [dirname(imported)], denyOnly });
				const nested = this.scanScript({ path: imported, interpreter: script.interpreter, cwd: dirname(imported) }, seen, depth + 1, denyOnly);
				refs.push(...nested.refs);
				unknown.push(...nested.unknown);
			}
		}
		return { refs, unknown };
	}

	/**
	 * The reads whose names the code builds at run time, as the user wants to hear about them: a
	 * note, findings to ask or block about, or nothing.
	 */
	private runtimeFindings(collected: Collected, files: Finding[]): { listed: Finding[]; note?: string } {
		const level = this.config.runtimeNames;
		if (level === "off" || collected.unknown === undefined) return { listed: [] };
		// A read on a line that already names a protected file is asked about with that file. In a
		// command, a word that ends in a protected type is already reported as that word.
		const reads = collected.unknown.filter((read) =>
			read.source === "command" ? !files.some((finding) => finding.display === read.text) : !files.some((finding) => finding.sources.includes(read.source)),
		);
		if (reads.length === 0) return { listed: [] };
		if (level === "notify") {
			const shown = reads.slice(0, MAX_RUNTIME_LISTED).map((read) => `${read.source}: ${read.text}${read.origin === "unknown" ? "" : ` (${ORIGIN_TEXT[read.origin] ?? read.origin})`}`);
			return {
				listed: [],
				note:
					`FileGuard cannot tell which file(s) ${collected.subject ?? "this call"} reads: their names are built at run time. ` +
					`${shown.join("; ")}${reads.length > shown.length ? `; and ${reads.length - shown.length} more` : ""}`,
			};
		}
		return {
			listed: reads.map((read) => ({
				key: `runtime:${read.source}:${read.text}`,
				canonical: "",
				display: read.text,
				level: level === "block" ? "deny" : "ask",
				rule: ORIGIN_TEXT[read.origin] ?? ORIGIN_TEXT.unknown,
				sources: [read.source],
				pattern: false,
				missing: false,
				runtime: true,
			})),
		};
	}

	/**
	 * How a file is treated when Pi wants to read it, by the strictest rule that covers it: its file
	 * type, its path or a pattern. Undefined when no rule covers it.
	 */
	treatmentOf(absolute: string): Level | undefined {
		return this.ruleOf(absolute)?.level;
	}

	/** The rule that covers a file, or undefined when the file is not protected. */
	private ruleOf(absolute: string): Covered | undefined {
		const canonical = canonicalPath(absolute);
		for (const [rules, level] of [
			[this.deny, "deny"],
			[this.ask, "ask"],
			[this.notify, "notify"],
		] as Array<[Rules, Level]>) {
			const rule = rules.typeOf(absolute) ?? rules.matching(canonical);
			if (rule !== undefined) return { level, rule };
		}
		return undefined;
	}

	/** Turns names into files, keeping the ones a rule covers and expanding globs. */
	private resolve(refs: RawRef[]): Finding[] {
		const findings = new Map<string, Finding>();
		for (const ref of refs) {
			const base = ref.baseDirs[0];
			if (base === undefined) continue;
			const add = (candidate: Omit<Finding, "level" | "rule" | "sources">, path: string, cover?: Covered) => {
				// A folder stands in for files that could not be listed; it always asks.
				const found = cover ?? this.ruleOf(path);
				// A name counts only when a rule covers it, and a channel with asking off only reports
				// the files that are never to be read.
				if (!found || (ref.denyOnly && found.level !== "deny")) return;
				const known = findings.get(candidate.key);
				if (known) {
					// A file that the call reads and replaces is reported as replaced.
					if (RANK[found.level] > RANK[known.level]) Object.assign(known, found);
					if (ref.overwrite && !known.overwrite) known.overwrite = true;
					if (!known.sources.includes(ref.source)) known.sources.push(ref.source);
				} else {
					const finding: Finding = { ...candidate, ...found, sources: [ref.source] };
					if (ref.built) finding.rule = `${finding.rule}, name built at run time`;
					findings.set(candidate.key, finding);
				}
			};
			if (ref.literal) {
				add({ key: canonicalPath(ref.ref), canonical: ref.ref, display: toDisplay(ref.ref, this.cwd), pattern: false, missing: false }, ref.ref, {
					level: "ask",
					rule: "any type",
				});
				continue;
			}
			if (ref.folder) {
				// A folder stands for the files in it, whether it is there yet or not.
				const absolute = resolve(base, expandHome(ref.ref));
				add(
					{ key: canonicalPath(absolute) + "/", canonical: absolute, display: toDisplay(absolute, this.cwd) + "/", pattern: false, missing: !existsSync(absolute) },
					absolute,
				);
				continue;
			}
			if (hasGlobChars(ref.ref) && !ref.overwrite) {
				const expansion = expandGlob(ref.ref, base, GLOB_LIMIT);
				for (const file of expansion.files) {
					add({ key: canonicalPath(file), canonical: file, display: toDisplay(file, this.cwd), pattern: false, missing: false }, file);
				}
				// The pattern stands in for itself when it matched nothing, or not everything.
				if (expansion.files.length === 0 || expansion.partial) {
					const pattern = resolve(base, expandHome(ref.ref));
					add({ key: `glob:${canonicalPath(pattern)}`, canonical: pattern, display: ref.ref, pattern: true, missing: expansion.files.length === 0 }, pattern);
				}
				continue;
			}
			const absolute = resolve(base, expandHome(ref.ref));
			// A folder is not read as a file; what matters is the files in it.
			if (isDirectory(absolute)) continue;
			const exists = existsSync(absolute);
			// A sentence can mention a file type in the shape of `.csv`; a file that is only a dot and more is read only when it is there.
			// So is a file the call would overwrite: one that is not there yet is new, and nothing in it is lost.
			if ((ref.lone || ref.overwrite) && !exists) continue;
			add(
				{ key: canonicalPath(absolute), canonical: absolute, display: exists ? toDisplay(absolute, this.cwd) : ref.ref, pattern: false, missing: !exists, ...(ref.overwrite ? { overwrite: true } : {}) },
				absolute,
			);
		}
		return [...findings.values()];
	}

	private isAllowed(finding: Finding): boolean {
		// Approving a folder for the session approves the files in it.
		const keys = [...this.approved];
		const covers = (key: string): boolean => keys.includes(key) || keys.some((approved) => approved.endsWith("/") && key.startsWith(approved));
		// A read whose name is built at run time names no path that a pattern could match.
		if (finding.runtime) return false;
		// Reading the file was allowed, for the session or by a never-ask path. Replacing it was not.
		if (finding.overwrite) return covers(CHANGE + finding.key);
		if (covers(finding.key)) return true;
		if (this.allowPatterns.length === 0) return false;
		const target = canonicalPath(finding.canonical);
		// A pattern that covers a folder covers the folder itself, not only what is below it.
		const folder = finding.key.endsWith("/") ? finding.key : undefined;
		return this.allowPatterns.some((pattern) => matchesPattern(pattern, target) || (folder !== undefined && matchesPattern(pattern, folder)));
	}
}
