/**
 * Path identity, glob matching and path display.
 *
 * The allow list and remembered approvals compare *canonical* paths: absolute, with symlinks
 * resolved when the path exists. That way a link or a `..` segment cannot make a protected file
 * look like it lives in an allowed directory.
 */

import { closeSync, openSync, readdirSync, readSync, realpathSync, statSync, type Dirent } from "node:fs";
import { homedir } from "node:os";
import { extname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

/** Windows and macOS match file names without regard to case. */
export const CASE_FOLD = process.platform === "win32" || process.platform === "darwin";

export function foldCase(path: string): string {
	return CASE_FOLD ? path.toLowerCase() : path;
}

export function toPosix(path: string): string {
	return path.split(sep).join("/");
}

export function expandHome(path: string): string {
	if (path === "~") return homedir();
	if (path.startsWith("~/") || path.startsWith("~\\")) return join(homedir(), path.slice(2));
	return path;
}

/**
 * The identity of an absolute path. Existing paths go through `realpath`, so the result is the
 * physical file; a path that does not exist keeps its lexical form.
 */
export function canonicalPath(absolute: string): string {
	let real = absolute;
	try {
		real = realpathSync.native(absolute);
	} catch {
		// The path does not exist (or cannot be resolved): keep the lexical form.
	}
	return foldCase(toPosix(real));
}

export function isRegularFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

export function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

/**
 * Whether a file starts like a binary file. Ripgrep stops searching a file at its first NUL byte,
 * so a search does not read the text of such a file.
 */
function looksBinary(path: string): boolean {
	let handle: number | undefined;
	try {
		const buffer = Buffer.alloc(8192);
		handle = openSync(path, "r");
		const bytesRead = readSync(handle, buffer, 0, buffer.length, 0);
		return buffer.subarray(0, bytesRead).includes(0);
	} catch {
		// A file that cannot be opened is counted as text: that can only make the guard ask more often.
		return false;
	} finally {
		if (handle !== undefined) closeSync(handle);
	}
}

function hasWildcard(text: string): boolean {
	return /[*?[{]/.test(text);
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Turns one glob into a regular expression source. Supports `**`, `*`, `?`, `[...]` and `{a,b}`. */
function compileGlob(pattern: string): string {
	let out = "";
	for (let i = 0; i < pattern.length; i++) {
		const c = pattern[i];
		if (c === "*") {
			if (pattern[i + 1] === "*") {
				let j = i + 2;
				while (pattern[j] === "*") j++;
				if (pattern[j] === "/") {
					// `**/` also matches zero directories: `a/**/b` matches `a/b`.
					out += "(?:[^/]+/)*";
					i = j;
				} else {
					out += ".*";
					i = j - 1;
				}
			} else {
				out += "[^/]*";
			}
		} else if (c === "?") {
			out += "[^/]";
		} else if (c === "[" && pattern.indexOf("]", i + 2) >= 0) {
			const end = pattern.indexOf("]", i + 2);
			const body = pattern.slice(i + 1, end);
			out += "[" + (body.startsWith("!") ? "^" + body.slice(1) : body) + "]";
			i = end;
		} else if (c === "{" && pattern.indexOf("}", i + 2) >= 0) {
			const end = pattern.indexOf("}", i + 2);
			out += "(?:" + pattern.slice(i + 1, end).split(",").map(compileGlob).join("|") + ")";
			i = end;
		} else if (c === "\\") {
			// Backslashes were turned into slashes before compiling; any that remain are literal.
			out += "\\\\";
		} else {
			out += escapeRegExp(c);
		}
	}
	return out;
}

export function globToRegExp(pattern: string): RegExp {
	const normalized = process.platform === "win32" ? pattern.split("\\").join("/") : pattern;
	return new RegExp("^" + compileGlob(normalized) + "$", CASE_FOLD ? "i" : "");
}

function joinPosix(base: string, rest: string): string {
	const trimmed = base.length > 1 ? base.replace(/\/+$/, "") : base;
	if (trimmed === "" || trimmed === ".") return rest;
	return trimmed.endsWith("/") ? trimmed + rest : trimmed + "/" + rest;
}

/**
 * Moves the wildcard-free leading part of a pattern through symlinks, so that `data/**` still
 * matches when `data` is a link, or when the working directory was reached through one.
 */
function canonicalPattern(absolutePattern: string): string {
	const wildcard = absolutePattern.search(/[*?[{]/);
	if (wildcard < 0) return canonicalPath(absolutePattern);
	const cut = absolutePattern.lastIndexOf("/", wildcard);
	const base = canonicalPath(absolutePattern.slice(0, cut + 1));
	return joinPosix(base, absolutePattern.slice(cut + 1));
}

const patternCache = new Map<string, RegExp[]>();

/** Regular expressions that a canonical path must match to be covered by an absolute pattern. */
function regexesFor(absolutePattern: string): RegExp[] {
	let cached = patternCache.get(absolutePattern);
	if (cached) return cached;
	const canonical = canonicalPattern(absolutePattern);
	cached = [globToRegExp(canonical)];
	// A pattern without wildcards also covers everything below that directory.
	if (!hasWildcard(canonical)) cached.push(globToRegExp(joinPosix(canonical, "**")));
	patternCache.set(absolutePattern, cached);
	return cached;
}

/** Whether a canonical path is covered by an absolute glob pattern. */
export function matchesPattern(absolutePattern: string, canonicalAbsolutePath: string): boolean {
	return regexesFor(absolutePattern).some((re) => re.test(canonicalAbsolutePath));
}

export interface GlobExpansion {
	/** Absolute paths of the matching files, in discovery order. */
	files: string[];
	/** True when the search stopped early because of a limit. */
	partial: boolean;
}

/** Directories that are never searched when expanding `**`. */
const SKIPPED_DIRS = new Set(["node_modules", ".git"]);
const MAX_SCANNED_ENTRIES = 5000;

interface SearchState {
	dir: string;
	/** Index of the pattern segment this directory's entries are matched against. */
	k: number;
}

/**
 * Lists the files a glob matches, starting from its wildcard-free leading directories. The walk
 * gives up after `limit` matches or a fixed number of entries, which makes `partial` true.
 */
export function expandGlob(pattern: string, cwd: string, limit = 50): GlobExpansion {
	const absolute = resolve(cwd, expandHome(pattern));
	const root = parse(absolute).root;
	const segments = toPosix(relative(root, absolute)).split("/").filter((segment) => segment !== "");

	let dir = root;
	let k = 0;
	while (k < segments.length && !hasWildcard(segments[k])) {
		dir = join(dir, segments[k]);
		k++;
	}
	if (k === segments.length) {
		return { files: isRegularFile(dir) ? [dir] : [], partial: false };
	}

	const matchers = segments.map((segment) => (segment === "**" ? undefined : globToRegExp(segment)));
	// A `**` segment in the tail matches any single name.
	const matchesSegment = (index: number, name: string) => matchers[index]?.test(name) ?? true;
	const files = new Set<string>();
	const queue: SearchState[] = [{ dir, k }];
	let partial = false;
	let scanned = 0;

	for (let head = 0; head < queue.length; head++) {
		if (files.size >= limit) {
			partial = true;
			break;
		}
		const state = queue[head];
		let entries;
		try {
			entries = readdirSync(state.dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (++scanned > MAX_SCANNED_ENTRIES) {
				partial = true;
				break;
			}
			const full = join(state.dir, entry.name);
			const directory = entry.isDirectory();
			if (segments[state.k] === "**") {
				// `**` consumes any number of directories, or none at all.
				if (directory) {
					if (!SKIPPED_DIRS.has(entry.name)) queue.push({ dir: full, k: state.k });
					if (state.k + 1 < segments.length && matchesSegment(state.k + 1, entry.name)) {
						queue.push({ dir: full, k: state.k + 1 });
					}
				} else {
					const rest = state.k + 1;
					if (rest === segments.length || (rest === segments.length - 1 && matchesSegment(rest, entry.name))) files.add(full);
				}
			} else if (state.k === segments.length - 1) {
				if (entry.isFile() && matchesSegment(state.k, entry.name)) files.add(full);
			} else if (directory && matchesSegment(state.k, entry.name)) {
				queue.push({ dir: full, k: state.k + 1 });
			}
			if (files.size >= limit) {
				partial = true;
				break;
			}
		}
	}
	return { files: [...files].slice(0, limit), partial };
}

export interface FileSearch {
	/** Absolute paths of the files found, nearest the root first. */
	files: string[];
	/** False when the walk stopped early, at `limit` files or at `maxEntries` entries. */
	complete: boolean;
}

export interface FileSearchLimits {
	/** The most files to list. */
	limit?: number;
	/** The most entries to look at, so that a huge folder costs at most a moment. */
	maxEntries?: number;
}

const DEFAULT_MAX_ENTRIES = 50_000;
/** The files of one type that are opened to judge whether that type holds text. */
const SAMPLES_PER_TYPE = 3;

/**
 * Lists the files under a folder that `accept` selects and that hold text. Symbolic links are not
 * followed, and `node_modules` and `.git` are not entered.
 *
 * Whether a file type holds text is judged from its first few files: if one of them does, all of
 * them count. Opening every file would be slow in a folder of a thousand spreadsheets.
 */
export function findFiles(root: string, accept: (file: string) => boolean, { limit = 50, maxEntries = DEFAULT_MAX_ENTRIES }: FileSearchLimits = {}): FileSearch {
	const files: string[] = [];
	const queue = [root];
	/** Per file type: whether it holds text, and how many of its files were opened to find out. */
	const types = new Map<string, { text: boolean; opened: number }>();
	let walked = 0;
	for (let head = 0; head < queue.length; head++) {
		let entries: Dirent[];
		try {
			entries = readdirSync(queue[head], { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (++walked > maxEntries) return { files, complete: false };
			const full = join(queue[head], entry.name);
			if (entry.isDirectory()) {
				if (!SKIPPED_DIRS.has(entry.name)) queue.push(full);
			} else if (entry.isFile() && accept(full)) {
				const type = extname(entry.name).toLowerCase();
				const known = types.get(type) ?? { text: false, opened: 0 };
				if (!known.text && known.opened < SAMPLES_PER_TYPE) {
					known.opened += 1;
					if (!looksBinary(full)) known.text = true;
				}
				types.set(type, known);
				if (known.text) {
					files.push(full);
					if (files.length >= limit) return { files, complete: false };
				}
			}
		}
	}
	return { files, complete: true };
}

/** A path for people: relative to `cwd` when inside it, `~` for the home directory. */
export function toDisplay(absolute: string, cwd: string): string {
	if (!isAbsolute(absolute)) return absolute;
	const posix = toPosix(resolve(absolute));
	const folded = foldCase(posix);
	/** The path relative to `base` when it lies inside it. */
	const within = (base: string): string | undefined => {
		const prefix = foldCase(base.endsWith("/") ? base : base + "/");
		return folded.startsWith(prefix) ? posix.slice(prefix.length) : undefined;
	};
	const home = within(toPosix(homedir()));
	return within(toPosix(cwd)) ?? (home === undefined ? absolute : "~/" + home);
}
