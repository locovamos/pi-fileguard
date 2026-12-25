/**
 * Finds the local files a script imports, so that a command which runs a script can also be
 * checked against the modules it pulls in. Only files next to the script or below it count;
 * installed packages are not read.
 */

import { dirname, join } from "node:path";
import { isRegularFile } from "./paths.ts";
import { codeExtOf } from "./refs.ts";

const JS_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".json"];

function existing(candidates: string[]): string[] {
	const found: string[] = [];
	for (const candidate of candidates) {
		if (isRegularFile(candidate) && !found.includes(candidate)) found.push(candidate);
	}
	return found;
}

/** `from . import x`, `from ..pkg.mod import y`, `from local.mod import z`, `import local`, `import pkg.mod`. */
function pythonImports(code: string, scriptDir: string): string[] {
	const candidates: string[] = [];
	const names = (list: string) =>
		list
			.split(",")
			.map((name) => name.trim().split(/\s+as\s+/)[0] ?? "")
			.filter((name) => /^\w+$/.test(name));
	/**
	 * The files a dotted module path can name below `base`: the module, the package it lies in
	 * (importing a module runs each package's `__init__.py`), and a module named after each imported name.
	 */
	const add = (base: string, module: string, imported: string[]) => {
		const parts = module === "" ? [] : module.split(".");
		for (let i = 1; i <= parts.length; i++) candidates.push(join(base, ...parts.slice(0, i), "__init__.py"));
		if (parts.length > 0) candidates.push(join(base, ...parts) + ".py");
		for (const name of imported) candidates.push(join(base, ...parts, name + ".py"));
	};
	for (const match of code.matchAll(/^[ \t]*from[ \t]+(\.*)([\w.]*)[ \t]+import[ \t]+(.+)$/gm)) {
		let base = scriptDir;
		for (let i = 1; i < match[1].length; i++) base = dirname(base);
		add(base, match[2], names(match[3]));
	}
	// Only modules next to the script count; installed packages are not read.
	for (const match of code.matchAll(/^[ \t]*import[ \t]+([\w.]+(?:[ \t]*,[ \t]*[\w.]+)*)/gm)) {
		for (const module of match[1].split(",").map((name) => name.trim())) add(scriptDir, module, []);
	}
	return existing(candidates);
}

/** Relative `import ... from`, `import()`, `import "x"` and `require()` specifiers. */
function jsImports(code: string, scriptDir: string): string[] {
	const specifiers = new Set<string>();
	const patterns = [
		/\bfrom\s*["']([^"'\n]+)["']/g,
		/\bimport\s*\(\s*["']([^"'\n]+)["']\s*\)/g,
		/\bimport\s+["']([^"'\n]+)["']/g,
		/\brequire\s*\(\s*["']([^"'\n]+)["']\s*\)/g,
	];
	for (const pattern of patterns) {
		for (const match of code.matchAll(pattern)) specifiers.add(match[1]);
	}
	const candidates: string[] = [];
	for (const specifier of specifiers) {
		if (!specifier.startsWith("./") && !specifier.startsWith("../") && specifier !== "." && specifier !== "..") continue;
		const base = join(scriptDir, specifier);
		candidates.push(base);
		for (const extension of JS_EXTENSIONS) candidates.push(base + extension, join(base, "index" + extension));
		// TypeScript resolves `./x.js` to `x.ts`.
		if (/\.[cm]?js$/.test(specifier)) candidates.push(base.replace(/\.[cm]?js$/, (extension) => extension.replace("js", "ts")));
	}
	return existing(candidates);
}

/** The local files that `scriptPath` imports. */
export function findLocalImports(code: string, scriptPath: string): string[] {
	const scriptDir = dirname(scriptPath);
	const ext = codeExtOf(scriptPath);
	if (ext === "py" || ext === "pyw" || ext === "pyi" || ext === "ipynb") return pythonImports(code, scriptDir);
	if (/^(jsx?|tsx?|mjsx?|cjsx?|mts|cts|vue|svelte)$/.test(ext)) return jsImports(code, scriptDir);
	return [];
}
