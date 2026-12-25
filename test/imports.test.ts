import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { findLocalImports } from "../src/imports.ts";
import { makeProject } from "./helpers.ts";

const PYTHON_PROJECT = {
	"main.py": [
		"import os",
		"import pandas as pd",
		"from loader import load",
		"from . import sibling",
		"from .pkg.mod import thing",
		"from ..parent import other",
		"import missing_module",
		"# from commented import nope",
		"from typing import List",
	].join("\n"),
	"loader.py": "",
	"sibling.py": "",
	"pkg/__init__.py": "",
	"pkg/mod.py": "",
	"parent.py": "",
	"nested/child.py": "from . import leaf\nfrom ..top import x\n",
	"nested/leaf.py": "",
	"top.py": "",
};

const JS_PROJECT = {
	"src/app.ts": [
		'import x from "./lib";',
		'import { y } from "../shared/util.js";',
		'const z = require("./data.json");',
		'const lazy = import("./lazy");',
		'import "polyfill-package";',
		'import fs from "node:fs";',
		'export * from "./reexport"',
	].join("\n"),
	"src/lib.ts": "",
	"src/data.json": "{}",
	"src/lazy/index.js": "",
	"src/reexport.tsx": "",
	"shared/util.ts": "",
	"node_modules/polyfill-package/index.js": "",
};

/** The imports of a file in a project, as `/`-separated paths relative to the project, sorted. */
function importsOf(dir: string, path: string): string[] {
	const absolute = join(dir, path);
	return findLocalImports(readFileSync(absolute, "utf8"), absolute)
		.map((file) => file.slice(dir.length + 1).split("\\").join("/"))
		.sort();
}

test("Python: relative imports and local top-level modules are followed; installed packages are not", (t) => {
	const { dir, cleanup } = makeProject(PYTHON_PROJECT);
	t.after(cleanup);
	// Importing `pkg.mod` runs the package's `__init__.py` as well.
	assert.deepEqual(importsOf(dir, "main.py"), ["loader.py", "pkg/__init__.py", "pkg/mod.py", "sibling.py"]);
	assert.deepEqual(importsOf(dir, "nested/child.py"), ["nested/leaf.py", "top.py"]);
});

test("Python: a dotted path names the module inside its folder", (t) => {
	const { dir, cleanup } = makeProject({
		"app.py": "from private.helper import load\nimport pkg.mod, os\nfrom pkg import thing\n",
		"private/__init__.py": "",
		"private/helper.py": "",
		"pkg/__init__.py": "",
		"pkg/mod.py": "",
		"pkg/thing.py": "",
	});
	t.after(cleanup);
	assert.deepEqual(importsOf(dir, "app.py"), ["pkg/__init__.py", "pkg/mod.py", "pkg/thing.py", "private/__init__.py", "private/helper.py"]);
});

test("JavaScript: relative specifiers are resolved with their extensions; packages are not", (t) => {
	const { dir, cleanup } = makeProject(JS_PROJECT);
	t.after(cleanup);
	assert.deepEqual(importsOf(dir, "src/app.ts"), ["shared/util.ts", "src/data.json", "src/lazy/index.js", "src/lib.ts", "src/reexport.tsx"]);
});

test("other languages and missing files have no local imports", (t) => {
	const { dir, cleanup } = makeProject({ "a.rb": 'require "x"', "b.sql": "select 1" });
	t.after(cleanup);
	assert.deepEqual(importsOf(dir, "a.rb"), []);
	assert.deepEqual(importsOf(dir, "b.sql"), []);
	assert.deepEqual(findLocalImports("import os", join(dir, "missing.py")), []);
});
