import assert from "node:assert/strict";
import { symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CASE_FOLD, canonicalPath, expandGlob, findFiles, globToRegExp, matchesPattern, toDisplay } from "../src/paths.ts";
import { makeProject, unix } from "./helpers.ts";

const FILES = {
	"data/a.csv": "x",
	"data/b.csv": "x",
	"data/c.xlsx": "x",
	"data/sub/d.csv": "x",
	"data/sub/deep/e.csv": "x",
	"node_modules/pkg/n.csv": "x",
	"test/fixtures/f.csv": "x",
	"top.csv": "x",
};

/** A pattern as an absolute POSIX path, the way the guard passes it around. */
function patternFor(dir: string, pattern: string): string {
	return unix(join(dir, pattern));
}

test("a glob becomes a regular expression", () => {
	const match = (pattern: string, path: string) => globToRegExp(pattern).test(path);
	assert.equal(match("*.csv", "a.csv"), true);
	assert.equal(match("*.csv", "a/b.csv"), false);
	assert.equal(match("*.csv", "a.xlsx"), false);
	assert.equal(match("data/**", "data/a.csv"), true);
	assert.equal(match("data/**", "data/x/y.csv"), true);
	assert.equal(match("data/**", "other/a.csv"), false);
	assert.equal(match("data/**/*.csv", "data/a.csv"), true);
	assert.equal(match("data/**/*.csv", "data/x/a.csv"), true);
	assert.equal(match("**/*.csv", "a.csv"), true);
	assert.equal(match("**/*.csv", "x/y/a.csv"), true);
	assert.equal(match("{a,b}.csv", "b.csv"), true);
	assert.equal(match("{a,b}.csv", "c.csv"), false);
	assert.equal(match("[ab].csv", "a.csv"), true);
	assert.equal(match("[!ab].csv", "a.csv"), false);
	assert.equal(match("[!ab].csv", "c.csv"), true);
	assert.equal(match("?.csv", "a.csv"), true);
	assert.equal(match("?.csv", "ab.csv"), false);
	// Dots in the pattern are literal dots.
	assert.equal(match("a.b.csv", "axb.csv"), false);
	assert.equal(match("a.b.csv", "a.b.csv"), true);
});

test("backslashes in patterns work as separators on Windows, and names match without case there", () => {
	const windows = process.platform === "win32";
	assert.equal(globToRegExp("data\\*.csv").test("data/a.csv"), windows);
	if (CASE_FOLD) assert.equal(globToRegExp("DATA/*.csv").test("data/A.csv"), true);
	else assert.equal(globToRegExp("DATA/*.csv").test("data/A.csv"), false);
});

test("a glob is expanded from its wildcard-free directories", (t) => {
	const { dir, cleanup } = makeProject(FILES);
	t.after(cleanup);
	const names = (pattern: string, limit?: number) => {
		const result = expandGlob(pattern, dir, limit);
		const files = result.files.map((file) => unix(file).slice(unix(dir).length + 1)).sort();
		return { files, partial: result.partial };
	};
	assert.deepEqual(names("data/*.csv"), { files: ["data/a.csv", "data/b.csv"], partial: false });
	assert.deepEqual(names("data/**/*.csv"), { files: ["data/a.csv", "data/b.csv", "data/sub/d.csv", "data/sub/deep/e.csv"], partial: false });
	assert.deepEqual(names("data/?.csv"), { files: ["data/a.csv", "data/b.csv"], partial: false });
	assert.deepEqual(names("data/{a,b}.csv"), { files: ["data/a.csv", "data/b.csv"], partial: false });
	assert.deepEqual(names("*.csv"), { files: ["top.csv"], partial: false });
	// `node_modules` is never searched.
	assert.equal(names("**/*.csv").files.includes("node_modules/pkg/n.csv"), false);
	assert.deepEqual(names("data/a.csv"), { files: ["data/a.csv"], partial: false });
	// A directory or a missing path is not a file.
	assert.deepEqual(names("data"), { files: [], partial: false });
	assert.deepEqual(names("missing/*.csv"), { files: [], partial: false });
	// Stopping at a limit is reported.
	assert.equal(names("**/*.csv", 2).partial, true);
	assert.equal(names("**/*.csv", 2).files.length, 2);
});

test("an allow pattern covers a directory, its contents, and globs, but not paths that only look similar", (t) => {
	const { dir, cleanup } = makeProject(FILES);
	t.after(cleanup);
	const canon = (path: string) => canonicalPath(join(dir, path));
	const allowed = (pattern: string, path: string) => matchesPattern(patternFor(dir, pattern), canon(path));

	assert.equal(allowed("test/fixtures", "test/fixtures/f.csv"), true);
	assert.equal(allowed("test/fixtures/", "test/fixtures/f.csv"), true);
	assert.equal(allowed("test/fixtures/*.csv", "test/fixtures/f.csv"), true);
	assert.equal(allowed("test/**", "test/fixtures/f.csv"), true);
	assert.equal(allowed("data/**", "data/sub/deep/e.csv"), true);
	assert.equal(allowed("*.csv", "top.csv"), true);
	assert.equal(allowed("{data,test}/**", "test/fixtures/f.csv"), true);

	assert.equal(allowed("test/fixtures/*.csv", "data/a.csv"), false);
	assert.equal(allowed("data/*.csv", "data/sub/d.csv"), false);
	assert.equal(allowed("data/**", "top.csv"), false);
	assert.equal(allowed("data/**", "data/../top.csv"), false);
	assert.equal(allowed("test", "test-fixtures/f.csv"), false);
});

test("a link into an allowed directory does not make a file allowed", (t) => {
	const { dir, cleanup } = makeProject({ ...FILES, "private/secret.csv": "x" });
	t.after(cleanup);
	let linked = true;
	try {
		symlinkSync(join(dir, "private"), join(dir, "test", "fixtures", "link"), process.platform === "win32" ? "junction" : "dir");
	} catch {
		linked = false;
	}
	if (!linked) return t.skip("this system does not allow creating links");

	const canon = (path: string) => canonicalPath(join(dir, path));
	const allowed = (pattern: string, path: string) => matchesPattern(patternFor(dir, pattern), canon(path));
	// The name sits under the allowed directory, but the file it opens lives in `private`.
	assert.equal(allowed("test/fixtures/**", "test/fixtures/link/secret.csv"), false);
	assert.equal(allowed("private/**", "test/fixtures/link/secret.csv"), true);
});

test("the identity of a path follows links for existing files and stays lexical otherwise", (t) => {
	const { dir, cleanup } = makeProject({ "a.csv": "x" });
	t.after(cleanup);
	const existing = canonicalPath(join(dir, "a.csv"));
	assert.equal(existing.endsWith("/a.csv"), true);
	assert.equal(existing, canonicalPath(join(dir, "sub", "..", "a.csv")));
	assert.equal(existing.includes("/../"), false);
	assert.equal(canonicalPath(join(dir, "missing.csv")).endsWith("/missing.csv"), true);
	if (CASE_FOLD) assert.equal(canonicalPath(join(dir, "A.CSV")), existing);
});

test("paths are shown relative to the working directory or the home directory", (t) => {
	const { dir, cleanup } = makeProject(FILES);
	t.after(cleanup);
	assert.equal(toDisplay(join(dir, "data", "a.csv"), dir), unix("data/a.csv"));
	// `..` segments are resolved first.
	assert.equal(toDisplay(join(dir, "data", "..", "a.csv"), dir), "a.csv");
	assert.equal(toDisplay(join(homedir(), "x.csv"), dir), "~/x.csv");
	assert.equal(toDisplay("relative.csv", dir), "relative.csv");
	// A path outside the working directory is shown the same from any working directory.
	const outside = toDisplay(join(dir, "..", "elsewhere.csv"), join(dir, "data"));
	assert.equal(outside.includes("/../"), false);
	assert.equal(outside, toDisplay(join(dir, "..", "elsewhere.csv"), dir));
});

test("files are found through a folder, text files only, nearest the root first", (t) => {
	const { dir, cleanup } = makeProject({ ...FILES, "books.xlsx": "PK\u0000\u0003\u0004book", "empty.csv": "" });
	t.after(cleanup);
	const found = findFiles(dir, (file) => file.endsWith(".csv"));
	assert.equal(found.complete, true);
	const names = found.files.map((file) => unix(file.slice(dir.length + 1)));
	assert.deepEqual([...names].sort(), ["data/a.csv", "data/b.csv", "data/sub/d.csv", "data/sub/deep/e.csv", "empty.csv", "test/fixtures/f.csv", "top.csv"]);
	// Files at the top come before files deep in the tree.
	assert.ok(names.indexOf("top.csv") < names.indexOf("data/sub/deep/e.csv"), names.join(", "));
	// A file that starts like a binary file is left out, an empty one is not.
	assert.deepEqual(findFiles(dir, (file) => file.endsWith(".xlsx")).files.map((file) => unix(file.slice(dir.length + 1))), ["data/c.xlsx"]);
	// The walk stops at its limits and says so.
	const few = findFiles(dir, (file) => file.endsWith(".csv"), { limit: 2 });
	assert.equal(few.files.length, 2);
	assert.equal(few.complete, false);
	assert.equal(findFiles(dir, () => true, { maxEntries: 3 }).complete, false);
	assert.deepEqual(findFiles(join(dir, "missing"), () => true), { files: [], complete: true });
});

test("a walk does not follow links to other folders", (t) => {
	const { dir, cleanup } = makeProject({ "private/secret.csv": "x" });
	t.after(cleanup);
	try {
		symlinkSync(join(dir, "private"), join(dir, "linked"), process.platform === "win32" ? "junction" : "dir");
	} catch {
		return t.skip("this system does not allow creating links");
	}
	// Ripgrep does not follow links either, so what lies behind one is not searched.
	assert.deepEqual(findFiles(dir, (file) => file.endsWith(".csv")).files, [join(dir, "private", "secret.csv")]);
});
